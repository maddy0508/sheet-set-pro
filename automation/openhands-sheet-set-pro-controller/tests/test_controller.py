"""Unit tests for the Sheet Set Pro automation controller.

No live OpenHands account is contacted: the HTTP transport is replaced with a
recording fake, and the SDK is never imported (the controller imports it lazily
inside the session function). Git behaviour is exercised against throwaway
repositories in a temporary directory.
"""

from __future__ import annotations

import io
import json
import logging
import os
import subprocess
import sys
import tempfile
import unittest
import urllib.request
from contextlib import redirect_stderr
from pathlib import Path
from unittest import mock

CONTROLLER_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(CONTROLLER_ROOT / "scripts"))

import main as controller  # noqa: E402

API_KEY = "oh_test_key_do_not_leak_0123456789"
AUTOMATION_ID = "11111111-2222-3333-4444-555555555555"
CURRENT_RUN = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
CALLBACK_URL = "https://app.all-hands.dev/api/automation/v1/runs/run-1/complete"
PR_URL = "https://github.com/maddy0508/sheet-set-pro/pull/42"


def base_env(**overrides: str) -> dict[str, str]:
    env = {
        "OPENHANDS_API_KEY": API_KEY,
        "AUTOMATION_API_URL": "https://app.all-hands.dev/api/automation",
        "AUTOMATION_RUN_ID": CURRENT_RUN,
        "AUTOMATION_CALLBACK_URL": CALLBACK_URL,
        "AUTOMATION_CALLBACK_API_KEY": API_KEY,
        "AUTOMATION_EVENT_PAYLOAD": json.dumps(
            {"automation_id": AUTOMATION_ID, "trigger": "cron"}
        ),
        "SHEET_SET_PRO_REPOSITORY": "https://github.com/maddy0508/sheet-set-pro",
        "SHEET_SET_PRO_BRANCH": "main",
    }
    env.update(overrides)
    return env


def progress_report(**overrides):
    report = {
        "outcome": "progress",
        "summary": "Implemented the sheet lap rules.",
        "next_task": "Add purlin spacing to the layout engine.",
        "evidence": ["npm test: 365 passed", "commit 8a0d1b3"],
        "pull_requests": [PR_URL],
        "blockers": [],
    }
    report.update(overrides)
    return report


class RecordingTransport:
    """Stands in for urllib: records requests, answers from a handler map."""

    def __init__(self, handler=None):
        self.requests: list[dict] = []
        self.handler = handler or (lambda method, url, body: (200, b"{}"))

    def __call__(self, request: urllib.request.Request, timeout: float):
        record = {
            "method": request.get_method(),
            "url": request.full_url,
            "headers": {key.lower(): value for key, value in request.header_items()},
            "body": json.loads(request.data.decode()) if request.data else None,
        }
        self.requests.append(record)
        return self.handler(record["method"], record["url"], record["body"])

    def calls(self, method: str, fragment: str = "") -> list[dict]:
        return [
            item
            for item in self.requests
            if item["method"] == method and fragment in item["url"]
        ]

    @property
    def callbacks(self) -> list[dict]:
        return [item for item in self.requests if item["url"] == CALLBACK_URL]


def run_main(env, transport, session_runner):
    with redirect_stderr(io.StringIO()):
        return controller.main(
            environ=env, transport=transport, session_runner=session_runner
        )


class ReportValidationTests(unittest.TestCase):
    def test_progress_report_is_accepted(self):
        report = controller.validate_report(progress_report())
        self.assertEqual(report["outcome"], "progress")
        self.assertEqual(report["pull_requests"], [PR_URL])

    def test_complete_report_is_accepted(self):
        report = controller.validate_report(
            {
                "outcome": "complete",
                "summary": "All approved scope implemented and verified.",
                "next_task": "",
                "evidence": ["npm test green", "npm run build green"],
                "pull_requests": [PR_URL],
                "blockers": [],
            }
        )
        self.assertEqual(report["outcome"], "complete")

    def test_blocked_report_is_accepted(self):
        report = controller.validate_report(
            {
                "outcome": "blocked",
                "summary": "Needs the owner to confirm the GST treatment.",
                "next_task": "",
                "evidence": ["Read the company settings screen"],
                "pull_requests": [],
                "blockers": ["Owner must confirm GST registration"],
            }
        )
        self.assertEqual(report["blockers"], ["Owner must confirm GST registration"])

    def test_invalid_outcome_is_rejected(self):
        with self.assertRaises(controller.ReportError):
            controller.validate_report(progress_report(outcome="in_progress"))

    def test_missing_summary_is_rejected(self):
        report = progress_report()
        del report["summary"]
        with self.assertRaises(controller.ReportError):
            controller.validate_report(report)

    def test_missing_evidence_is_rejected(self):
        report = progress_report()
        del report["evidence"]
        with self.assertRaises(controller.ReportError):
            controller.validate_report(report)

    def test_empty_evidence_is_rejected(self):
        with self.assertRaises(controller.ReportError):
            controller.validate_report(progress_report(evidence=[]))

    def test_missing_pull_requests_is_rejected(self):
        report = progress_report()
        del report["pull_requests"]
        with self.assertRaises(controller.ReportError):
            controller.validate_report(report)

    def test_progress_without_next_task_is_rejected(self):
        with self.assertRaises(controller.ReportError):
            controller.validate_report(progress_report(next_task="   "))

    def test_blocked_without_blocker_detail_is_rejected(self):
        with self.assertRaises(controller.ReportError):
            controller.validate_report(
                progress_report(outcome="blocked", blockers=[], next_task="")
            )

    def test_report_file_round_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / controller.REPORT_RELATIVE_PATH
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps(progress_report()), encoding="utf-8")
            report = controller.load_report(Path(tmp))
        self.assertEqual(report["summary"], "Implemented the sheet lap rules.")

    def test_missing_report_file_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(controller.ReportError):
                controller.load_report(Path(tmp))


class PullRequestUrlTests(unittest.TestCase):
    def test_matching_repository_url_is_accepted(self):
        self.assertTrue(
            controller.pull_request_belongs_to_repository(
                PR_URL, "https://github.com/maddy0508/sheet-set-pro"
            )
        )
        self.assertTrue(
            controller.pull_request_belongs_to_repository(
                PR_URL, "git@github.com:maddy0508/sheet-set-pro.git"
            )
        )

    def test_foreign_repository_url_is_rejected(self):
        self.assertFalse(
            controller.pull_request_belongs_to_repository(
                "https://github.com/someone/other-repo/pull/42",
                "https://github.com/maddy0508/sheet-set-pro",
            )
        )

    def test_non_pull_request_url_is_rejected(self):
        self.assertFalse(
            controller.pull_request_belongs_to_repository(
                "https://github.com/maddy0508/sheet-set-pro/issues/42",
                "https://github.com/maddy0508/sheet-set-pro",
            )
        )


class GitEvidenceTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.repo = self.root / "repo"
        self.remote = self.root / "remote.git"
        self.git("init", "--quiet", "--bare", str(self.remote), cwd=self.root)
        self.repo.mkdir()
        self.git("init", "--quiet", "-b", "main", cwd=self.repo)
        self.git("config", "user.email", "test@example.com", cwd=self.repo)
        self.git("config", "user.name", "Test", cwd=self.repo)
        self.git("remote", "add", "origin", str(self.remote), cwd=self.repo)
        (self.repo / "README.md").write_text("start\n", encoding="utf-8")
        self.commit("Initial commit")

    def tearDown(self):
        self._tmp.cleanup()

    def git(self, *args, cwd=None):
        result = subprocess.run(
            ["git", "-C", str(cwd or self.repo), *args],
            capture_output=True,
            text=True,
            check=True,
        )
        return result.stdout.strip()

    def commit(self, message, *, push=True):
        self.git("add", "-A")
        self.git("commit", "--quiet", "-m", message)
        if push:
            self.git("push", "--quiet", "--set-upstream", "origin", "main")

    def test_new_commits_are_detected(self):
        before = controller.commit_set(self.repo, "--all")
        (self.repo / "file.txt").write_text("work\n", encoding="utf-8")
        self.commit("Add file")
        after = controller.commit_set(self.repo, "--all")
        self.assertEqual(len(after - before), 1)

    def test_empty_commit_difference_is_not_progress(self):
        before = controller.commit_set(self.repo, "--all")
        with self.assertRaises(controller.ProgressError):
            controller.verify_progress(self.repo, before, progress_report(), "https://github.com/maddy0508/sheet-set-pro")

    def test_local_commit_is_not_reachable_from_a_remote(self):
        (self.repo / "file.txt").write_text("work\n", encoding="utf-8")
        self.git("add", "-A")
        self.git("commit", "--quiet", "-m", "Local only")
        head = self.git("rev-parse", "HEAD")
        self.assertNotIn(head, controller.remote_commit_set(self.repo))

    def test_pushed_commit_satisfies_verification(self):
        before = controller.commit_set(self.repo, "--all")
        (self.repo / "file.txt").write_text("work\n", encoding="utf-8")
        self.commit("Add pushed file")
        self.git("fetch", "--all", "--prune", "--quiet")
        progress = controller.verify_progress(
            self.repo, before, progress_report(), "https://github.com/maddy0508/sheet-set-pro"
        )
        self.assertTrue(progress.has_pushed_commit)

    def test_unpushed_commit_fails_verification(self):
        before = controller.commit_set(self.repo, "--all")
        (self.repo / "file.txt").write_text("work\n", encoding="utf-8")
        self.commit("Add file", push=False)
        self.git("fetch", "--all", "--prune", "--quiet")
        with self.assertRaises(controller.ProgressError):
            controller.verify_progress(
                self.repo, before, progress_report(), "https://github.com/maddy0508/sheet-set-pro"
            )

    def test_committed_report_fails_verification(self):
        before = controller.commit_set(self.repo, "--all")
        report_path = self.repo / controller.REPORT_RELATIVE_PATH
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(json.dumps(progress_report()), encoding="utf-8")
        self.git("add", "-f", controller.REPORT_RELATIVE_PATH)
        self.git("commit", "--quiet", "-m", "Oops, committed the report")
        self.git("push", "--quiet", "origin", "main")
        self.git("fetch", "--all", "--prune", "--quiet")
        with self.assertRaises(controller.ProgressError):
            controller.verify_progress(
                self.repo, before, progress_report(), "https://github.com/maddy0508/sheet-set-pro"
            )

    def test_decision_to_continue_names_the_next_task(self):
        progress = controller.Progress(
            new_commits=frozenset({"a"}), pushed_commits=frozenset({"a"})
        )
        decision = controller.decide(controller.validate_report(progress_report()), progress)
        self.assertEqual(decision.action, "continue")
        self.assertIn("purlin", decision.reason)

    def test_decision_to_stop_on_blocked_and_complete(self):
        empty = controller.Progress()
        for outcome in ("blocked", "complete"):
            report = controller.validate_report(
                {
                    "outcome": outcome,
                    "summary": "Stopped deliberately.",
                    "next_task": "",
                    "evidence": ["Reasons recorded"],
                    "pull_requests": [],
                    "blockers": ["Owner decision required"] if outcome == "blocked" else [],
                }
            )
            self.assertEqual(controller.decide(report, empty).action, "stop")


class DuplicateRunTests(unittest.TestCase):
    def test_own_run_is_not_duplicate(self):
        runs = [{"id": CURRENT_RUN, "status": "RUNNING"}]
        self.assertFalse(controller.another_run_is_active(runs, CURRENT_RUN))

    def test_pending_other_run_blocks_a_second_session(self):
        runs = [
            {"id": "other", "status": "PENDING"},
            {"id": CURRENT_RUN, "status": "RUNNING"},
        ]
        self.assertTrue(controller.another_run_is_active(runs, CURRENT_RUN))

    def test_running_other_run_blocks_a_second_session(self):
        runs = [{"run_id": "other", "status": "running"}]
        self.assertTrue(controller.another_run_is_active(runs, CURRENT_RUN))

    def test_terminal_runs_do_not_block(self):
        runs = [
            {"id": "a", "status": "COMPLETED"},
            {"id": "b", "status": "FAILED"},
            {"id": "c", "status": "CANCELLED"},
        ]
        self.assertFalse(controller.another_run_is_active(runs, CURRENT_RUN))

    def test_duplicate_run_skips_the_ai_conversation(self):
        transport = RecordingTransport(
            lambda method, url, body: (
                (200, json.dumps({"runs": [{"id": "other", "status": "RUNNING"}], "total": 1}).encode())
                if method == "GET"
                else (200, b"{}")
            )
        )
        called = []
        code = run_main(
            base_env(),
            transport,
            lambda settings, env: called.append(True),
        )
        self.assertEqual(code, 0)
        self.assertEqual(called, [])
        self.assertEqual(len(transport.callbacks), 1)
        self.assertEqual(transport.calls("POST", "/dispatch"), [])


class ApiContractTests(unittest.TestCase):
    def test_api_base_prefers_the_injected_service_url(self):
        env = {"AUTOMATION_API_URL": "https://enterprise.example/api/automation/"}
        self.assertEqual(controller.resolve_api_base(env), "https://enterprise.example/api/automation")

    def test_api_base_falls_back_to_the_host(self):
        env = {"OPENHANDS_HOST": "https://app.all-hands.dev/"}
        self.assertEqual(
            controller.resolve_api_base(env), "https://app.all-hands.dev/api/automation"
        )

    def test_documented_routes_are_built_under_v1(self):
        base = "https://app.all-hands.dev/api/automation"
        self.assertEqual(
            controller.build_api_url(base, "/x/dispatch"),
            "https://app.all-hands.dev/api/automation/v1/x/dispatch",
        )
        self.assertEqual(
            controller.build_api_url(base, "/x/runs?limit=20"),
            "https://app.all-hands.dev/api/automation/v1/x/runs?limit=20",
        )

    def test_requests_use_bearer_authentication(self):
        transport = RecordingTransport(lambda m, u, b: (200, b'{"runs": []}'))
        client = controller.ApiClient(
            api_base="https://app.all-hands.dev/api/automation",
            api_key=API_KEY,
            transport=transport,
        )
        client.list_runs(AUTOMATION_ID)
        request = transport.requests[0]
        self.assertEqual(request["headers"]["authorization"], f"Bearer {API_KEY}")
        self.assertEqual(
            request["url"],
            f"https://app.all-hands.dev/api/automation/v1/{AUTOMATION_ID}/runs?limit=20",
        )

    def test_error_messages_redact_the_key(self):
        encoding = lambda value: (401, json.dumps({"detail": value}).encode())  # noqa: E731
        transport = RecordingTransport(
            lambda m, u, b: encoding(f"bad key {API_KEY}")
        )
        client = controller.ApiClient(
            api_base="https://app.all-hands.dev/api/automation",
            api_key=API_KEY,
            transport=transport,
            secrets=[API_KEY],
        )
        with self.assertRaises(controller.ControllerError) as caught:
            client.list_runs(AUTOMATION_ID)
        self.assertNotIn(API_KEY, str(caught.exception))

    def test_disable_uses_the_state_field(self):
        transport = RecordingTransport(lambda m, u, b: (200, b"{}"))
        client = controller.ApiClient(
            api_base="https://app.all-hands.dev/api/automation",
            api_key=API_KEY,
            transport=transport,
        )
        client.set_active(AUTOMATION_ID, active=False)
        patch = transport.requests[0]
        self.assertEqual(patch["method"], "PATCH")
        self.assertEqual(patch["body"], {"state": "INACTIVE"})
        self.assertTrue(patch["url"].endswith(f"/v1/{AUTOMATION_ID}"))

    def test_dispatch_retries_then_fails(self):
        transport = RecordingTransport(lambda m, u, b: (500, b'{"detail": "boom"}'))

        client = controller.ApiClient(
            api_base="https://app.all-hands.dev/api/automation",
            api_key=API_KEY,
            transport=transport,
        )
        original = controller.DISPATCH_RETRY_DELAY_SECONDS
        controller.DISPATCH_RETRY_DELAY_SECONDS = 0
        try:
            with self.assertRaises(controller.ControllerError):
                client.dispatch(AUTOMATION_ID)
        finally:
            controller.DISPATCH_RETRY_DELAY_SECONDS = original
        self.assertEqual(
            [item["method"] for item in transport.requests],
            ["POST"] * controller.MAX_DISPATCH_ATTEMPTS,
        )

    def test_run_list_parsing_accepts_both_shapes(self):
        self.assertEqual(
            len(controller.parse_runs({"runs": [{"id": "1"}, "junk"], "total": 1})), 1
        )
        self.assertEqual(len(controller.parse_runs([{"id": "1"}])), 1)
        self.assertEqual(controller.parse_runs({"unexpected": True}), [])


class RedactionTests(unittest.TestCase):
    def test_known_secret_is_removed(self):
        self.assertNotIn(API_KEY, controller.redact(f"key={API_KEY}", [API_KEY]))

    def test_bearer_header_is_removed(self):
        self.assertEqual(
            controller.redact("Authorization: Bearer abc.def-123"),
            "Authorization: ***",
        )

    def test_credentials_in_clone_url_are_removed(self):
        text = "fatal: https://x-access-token:ghs_secret@github.com/o/r.git denied"
        self.assertNotIn("ghs_secret", controller.redact(text))

    def test_filter_scrubs_log_records(self):
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        handler.addFilter(controller.RedactingFilter([API_KEY]))
        logger = logging.getLogger("sheet-set-pro.test")
        logger.addHandler(handler)
        logger.setLevel(logging.INFO)
        try:
            logger.info("using %s", API_KEY)
        finally:
            logger.removeHandler(handler)
        self.assertNotIn(API_KEY, stream.getvalue())
        self.assertIn("***", stream.getvalue())


class CallbackTests(unittest.TestCase):
    def test_callback_is_sent_once(self):
        transport = RecordingTransport(lambda m, u, b: (200, b"{}"))
        ledger = controller.CallbackLedger(
            url=CALLBACK_URL, key=API_KEY, run_id=CURRENT_RUN, transport=transport
        )
        self.assertTrue(ledger.send(controller.TERMINAL_SUCCESS, conversation_id="conv-1"))
        self.assertFalse(ledger.send(controller.TERMINAL_FAILURE, error="late"))
        self.assertEqual(len(transport.callbacks), 1)
        self.assertEqual(ledger.sent_status, controller.TERMINAL_SUCCESS)

    def test_callback_payload_matches_the_service_contract(self):
        transport = RecordingTransport(lambda m, u, b: (200, b"{}"))
        ledger = controller.CallbackLedger(
            url=CALLBACK_URL, key=API_KEY, run_id=CURRENT_RUN, transport=transport
        )
        ledger.send(controller.TERMINAL_SUCCESS, conversation_id="conv-1", cost=1.25)
        body = transport.callbacks[0]["body"]
        self.assertEqual(
            set(body), {"status", "run_id", "conversation_id", "cost"}
        )
        self.assertEqual(body["status"], "COMPLETED")
        self.assertEqual(transport.callbacks[0]["headers"]["authorization"], f"Bearer {API_KEY}")

    def test_already_terminal_run_is_not_a_new_failure(self):
        transport = RecordingTransport(
            lambda m, u, b: (409, b'{"detail": "Run is COMPLETED, expected RUNNING"}')
        )
        ledger = controller.CallbackLedger(
            url=CALLBACK_URL, key=API_KEY, run_id=CURRENT_RUN, transport=transport
        )
        self.assertFalse(ledger.send(controller.TERMINAL_FAILURE, error="too late"))

    def test_sdk_callback_url_is_hidden_during_the_session(self):
        os.environ["AUTOMATION_CALLBACK_URL"] = CALLBACK_URL
        try:
            with controller.hidden_env(("AUTOMATION_CALLBACK_URL",)):
                self.assertNotIn("AUTOMATION_CALLBACK_URL", os.environ)
            self.assertEqual(os.environ["AUTOMATION_CALLBACK_URL"], CALLBACK_URL)
        finally:
            os.environ.pop("AUTOMATION_CALLBACK_URL", None)

    def test_callback_error_text_is_redacted(self):
        transport = RecordingTransport(lambda m, u, b: (200, b"{}"))
        ledger = controller.CallbackLedger(
            url=CALLBACK_URL, key=API_KEY, run_id=CURRENT_RUN, transport=transport, secrets=[API_KEY]
        )
        ledger.send(controller.TERMINAL_FAILURE, error=f"auth failed with {API_KEY}")
        self.assertNotIn(API_KEY, transport.callbacks[0]["body"]["error"])


class SettingsTests(unittest.TestCase):
    def test_missing_api_key_fails_without_disclosing_anything(self):
        env = base_env()
        env.pop("OPENHANDS_API_KEY")
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        previous_propagate = controller.LOG.propagate
        controller.LOG.addHandler(handler)
        controller.LOG.propagate = False
        try:
            code = controller.main(environ=env, transport=RecordingTransport())
        finally:
            controller.LOG.removeHandler(handler)
            controller.LOG.propagate = previous_propagate
        self.assertEqual(code, 2)
        self.assertIn("OPENHANDS_API_KEY", stream.getvalue())
        self.assertNotIn(API_KEY, stream.getvalue())

    def test_missing_automation_id_fails(self):
        env = base_env(AUTOMATION_EVENT_PAYLOAD=json.dumps({"trigger": "cron"}))
        with self.assertRaises(controller.ControllerError) as caught:
            controller.Settings.from_env(env)
        self.assertIn("automation_id", str(caught.exception))

    def test_repository_and_branch_come_from_the_plugin_config_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "config.json"
            path.write_text(
                json.dumps(
                    {
                        "SHEET_SET_PRO_REPOSITORY": "https://github.com/maddy0508/other",
                        "SHEET_SET_PRO_BRANCH": "release",
                    }
                ),
                encoding="utf-8",
            )
            env = base_env(AUTOMATION_CONFIG_PATH=str(path))
            env.pop("SHEET_SET_PRO_REPOSITORY")
            env.pop("SHEET_SET_PRO_BRANCH")
            settings = controller.Settings.from_env(env)
        self.assertEqual(settings.repository, "https://github.com/maddy0508/other")
        self.assertEqual(settings.branch, "release")

    def test_environment_overrides_the_plugin_config_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "config.json"
            path.write_text(
                json.dumps({"SHEET_SET_PRO_BRANCH": "release"}), encoding="utf-8"
            )
            env = base_env(AUTOMATION_CONFIG_PATH=str(path))
            settings = controller.Settings.from_env(env)
        self.assertEqual(settings.branch, "main")

    def test_defaults_apply_when_nothing_is_configured(self):
        env = base_env()
        env.pop("SHEET_SET_PRO_REPOSITORY")
        env.pop("SHEET_SET_PRO_BRANCH")
        settings = controller.Settings.from_env(env)
        self.assertEqual(settings.repository, controller.DEFAULT_REPOSITORY)
        self.assertEqual(settings.branch, controller.DEFAULT_BRANCH)

    def test_callback_key_falls_back_to_the_cloud_key(self):
        env = base_env()
        env.pop("AUTOMATION_CALLBACK_API_KEY")
        settings = controller.Settings.from_env(env)
        self.assertEqual(settings.callback_key, API_KEY)

    def test_missing_sdk_runtime_is_reported_clearly(self):
        original = controller.sdk_available
        controller.sdk_available = lambda: False
        try:
            with self.assertRaises(controller.ControllerError) as caught:
                controller.ensure_sdk_runtime()
        finally:
            controller.sdk_available = original
        self.assertIn("OpenHands SDK", str(caught.exception))


class OrchestrationTests(unittest.TestCase):
    def _result(self, report, progress):
        return controller.SessionResult(
            report=controller.validate_report(report),
            progress=progress,
            conversation_id="conv-1",
            cost=0.5,
        )

    def test_progress_dispatches_the_next_run_before_completing(self):
        transport = RecordingTransport(
            lambda method, url, body: (200, json.dumps({"runs": []}).encode())
            if method == "GET"
            else (201, b'{"id": "next-run", "status": "PENDING"}')
            if url.endswith("/dispatch")
            else (200, b"{}")
        )
        progress = controller.Progress(
            new_commits=frozenset({"a"}), pushed_commits=frozenset({"a"})
        )
        code = run_main(
            base_env(),
            transport,
            lambda settings, env: self._result(progress_report(), progress),
        )
        self.assertEqual(code, 0)
        dispatch_index = next(
            i for i, item in enumerate(transport.requests) if item["url"].endswith("/dispatch")
        )
        callback_index = next(
            i for i, item in enumerate(transport.requests) if item["url"] == CALLBACK_URL
        )
        self.assertLess(dispatch_index, callback_index)
        self.assertEqual(transport.callbacks[0]["body"]["status"], "COMPLETED")
        self.assertEqual(transport.calls("PATCH"), [])

    def test_blocked_disables_the_automation_and_reports_success(self):
        transport = RecordingTransport(
            lambda method, url, body: (200, json.dumps({"runs": []}).encode())
            if method == "GET"
            else (200, b"{}")
        )
        blocked = {
            "outcome": "blocked",
            "summary": "Waiting on the owner.",
            "next_task": "",
            "evidence": ["Read the request"],
            "pull_requests": [],
            "blockers": ["Owner must approve the flashing rule"],
        }
        code = run_main(
            base_env(),
            transport,
            lambda settings, env: self._result(blocked, controller.Progress()),
        )
        self.assertEqual(code, 0)
        self.assertEqual(transport.calls("PATCH")[0]["body"], {"state": "INACTIVE"})
        self.assertEqual(transport.callbacks[0]["body"]["status"], "COMPLETED")
        self.assertEqual(transport.calls("POST", "/dispatch"), [])

    def test_failure_disables_the_automation_and_reports_failure(self):
        transport = RecordingTransport(
            lambda method, url, body: (200, json.dumps({"runs": []}).encode())
            if method == "GET"
            else (200, b"{}")
        )

        def explode(settings, env):
            raise controller.ControllerError("the conversation errored")

        code = run_main(base_env(), transport, explode)
        self.assertEqual(code, 1)
        self.assertEqual(transport.calls("PATCH")[0]["body"], {"state": "INACTIVE"})
        body = transport.callbacks[0]["body"]
        self.assertEqual(body["status"], "FAILED")
        self.assertIn("conversation errored", body["error"])
        self.assertEqual(len(transport.callbacks), 1)

    def test_progress_without_a_pushed_commit_is_a_failure(self):
        transport = RecordingTransport(
            lambda method, url, body: (200, json.dumps({"runs": []}).encode())
            if method == "GET"
            else (200, b"{}")
        )
        code = run_main(
            base_env(),
            transport,
            lambda settings, env: self._result(progress_report(), controller.Progress()),
        )
        self.assertEqual(code, 1)
        self.assertEqual(transport.callbacks[0]["body"]["status"], "FAILED")
        self.assertEqual(transport.calls("POST", "/dispatch"), [])


class PromptTests(unittest.TestCase):
    def test_prompt_states_the_worktree_report_path_and_the_rules(self):
        settings = controller.Settings.from_env(base_env())
        prompt = controller.build_agent_prompt(
            settings, Path("/workspace/sheet-set-pro"), Path("/workspace/sheet-set-pro/.openhands/autonomous-run-result.json")
        )
        self.assertIn("/workspace/sheet-set-pro", prompt)
        self.assertIn(controller.REPORT_RELATIVE_PATH, prompt)
        self.assertIn("Do not merge pull requests", prompt)
        self.assertIn("Xero", prompt)
        self.assertIn('"outcome"', prompt)


if __name__ == "__main__":
    unittest.main()


class FakeSdkSessionTests(unittest.TestCase):
    """Exercise the SDK wiring with a stand-in SDK that mirrors the verified surface."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.remote = self.root / "remote.git"
        self.origin_work = self.root / "origin-work"
        self._git(self.root, "init", "--quiet", "--bare", str(self.remote))
        self.origin_work.mkdir()
        self._git(self.origin_work, "init", "--quiet", "-b", "main")
        self._git(self.origin_work, "config", "user.email", "test@example.com")
        self._git(self.origin_work, "config", "user.name", "Test")
        (self.origin_work / "README.md").write_text("start\n", encoding="utf-8")
        self._git(self.origin_work, "add", "-A")
        self._git(self.origin_work, "commit", "--quiet", "-m", "Initial commit")
        self._git(self.origin_work, "remote", "add", "origin", str(self.remote))
        self._git(self.origin_work, "push", "--quiet", "--set-upstream", "origin", "main")

    def tearDown(self):
        self._tmp.cleanup()

    def _git(self, cwd, *args):
        return subprocess.run(
            ["git", "-C", str(cwd), *args], capture_output=True, text=True, check=True
        ).stdout.strip()

    def test_session_clones_converses_and_verifies(self):
        import types
        from types import SimpleNamespace

        remote_path = str(self.remote)
        workdir = self.root / "sandbox"
        workdir.mkdir()
        observed = {}

        class FakeWorkspace:
            def __init__(self, **kwargs):
                observed["workspace_kwargs"] = kwargs
                self.working_dir = str(workdir)
                self.repo_path = None

            def __enter__(self):
                return self

            def __exit__(self, exc_type, exc_val, exc_tb):
                # The SDK's real __exit__ posts the completion callback; prove the
                # controller hid the URL so only it can report the run.
                observed["callback_url_hidden"] = "AUTOMATION_CALLBACK_URL" not in os.environ
                return False

            def clone_repos(self, repos, target_dir=None):
                # The configured repository is the real GitHub URL; the fixture
                # clones the local bare remote so the test never uses the network.
                target = workdir / "sheet-set-pro"
                subprocess.run(
                    ["git", "clone", "--quiet", remote_path, str(target)],
                    check=True,
                    capture_output=True,
                )
                self.repo_path = target
                return SimpleNamespace(
                    failed_repos=[],
                    repo_mappings={repos[0]["url"]: SimpleNamespace(local_path=str(target))},
                )

            def get_llm(self, profile_name=None):
                observed["profile_name"] = profile_name
                return object()

        class FakeConversation:
            def __init__(self, agent, workspace, **kwargs):
                self.workspace = workspace
                self.kwargs = kwargs
                self.id = "conversation-123"
                self.execution_status = SimpleNamespace(value="finished")
                self.conversation_stats = SimpleNamespace(
                    get_combined_metrics=lambda: SimpleNamespace(accumulated_cost=0.42)
                )

            def send_message(self, prompt):
                observed["prompt"] = prompt

            def run(self):
                repo = str(self.workspace.repo_path)
                (self.workspace.repo_path / "feature.txt").write_text("work\n", encoding="utf-8")
                report = self.workspace.repo_path / controller.REPORT_RELATIVE_PATH
                report.parent.mkdir(parents=True, exist_ok=True)
                report.write_text(json.dumps(progress_report()), encoding="utf-8")
                for args in (
                    ("checkout", "--quiet", "-b", "openhands/feature"),
                    ("config", "user.email", "agent@example.com"),
                    ("config", "user.name", "Agent"),
                    ("add", "feature.txt"),
                    ("commit", "--quiet", "-m", "Add feature"),
                    ("push", "--quiet", "origin", "HEAD:refs/heads/openhands/feature"),
                ):
                    subprocess.run(["git", "-C", repo, *args], check=True, capture_output=True)

            def refresh_from_server(self):
                observed["refreshed"] = True

            def close(self):
                observed["closed"] = True

        fake_modules = {
            "openhands": types.ModuleType("openhands"),
            "openhands.sdk": types.ModuleType("openhands.sdk"),
            "openhands.sdk.automation": types.ModuleType("openhands.sdk.automation"),
            "openhands.tools": types.ModuleType("openhands.tools"),
            "openhands.tools.preset": types.ModuleType("openhands.tools.preset"),
            "openhands.tools.preset.default": types.ModuleType("openhands.tools.preset.default"),
            "openhands.workspace": types.ModuleType("openhands.workspace"),
        }
        fake_modules["openhands.sdk"].Conversation = FakeConversation
        fake_modules["openhands.sdk.automation"].automation_conversation_kwargs = lambda: {
            "tags": {"automationtrigger": "automation"}
        }
        fake_modules["openhands.tools.preset.default"].get_default_agent = (
            lambda llm, cli_mode=True: object()
        )
        fake_modules["openhands.workspace"].OpenHandsCloudWorkspace = FakeWorkspace

        original_modules = {name: sys.modules.get(name) for name in fake_modules}
        original_available = controller.sdk_available
        original_ensure = controller.ensure_sdk_runtime
        os.environ["AUTOMATION_CALLBACK_URL"] = CALLBACK_URL
        try:
            sys.modules.update(fake_modules)
            controller.sdk_available = lambda: True
            controller.ensure_sdk_runtime = lambda: None
            env = base_env()
            env["AUTOMATION_LLM_PROFILE_NAME"] = "fast"
            settings = controller.Settings.from_env(env)
            result = controller.run_development_session(settings, env)
            restored_callback = os.environ.get("AUTOMATION_CALLBACK_URL")
        finally:
            controller.sdk_available = original_available
            controller.ensure_sdk_runtime = original_ensure
            for name, module in original_modules.items():
                if module is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = module
            os.environ.pop("AUTOMATION_CALLBACK_URL", None)

        self.assertTrue(observed["callback_url_hidden"])
        self.assertTrue(observed["refreshed"])
        self.assertTrue(observed["closed"])
        self.assertEqual(observed["profile_name"], "fast")
        self.assertEqual(observed["workspace_kwargs"]["cloud_api_key"], API_KEY)
        self.assertIn(str(result.repository_path), observed["prompt"])
        self.assertIn(controller.REPORT_RELATIVE_PATH, observed["prompt"])
        self.assertEqual(result.conversation_id, "conversation-123")
        self.assertAlmostEqual(result.cost, 0.42)
        self.assertEqual(result.report["outcome"], "progress")
        self.assertTrue(result.progress.has_pushed_commit)
        self.assertEqual(
            controller.decide(result.report, result.progress).action, "continue"
        )
        self.assertEqual(restored_callback, CALLBACK_URL)

    def test_failed_conversation_status_is_an_error(self):
        import types
        from types import SimpleNamespace

        remote_path = str(self.remote)
        workdir = self.root / "sandbox2"
        workdir.mkdir()

        class FakeWorkspace:
            def __init__(self, **kwargs):
                self.working_dir = str(workdir)

            def __enter__(self):
                return self

            def __exit__(self, exc_type, exc_val, exc_tb):
                return False

            def clone_repos(self, repos, target_dir=None):
                # The configured repository is the real GitHub URL; the fixture
                # clones the local bare remote so the test never uses the network.
                target = workdir / "sheet-set-pro"
                subprocess.run(
                    ["git", "clone", "--quiet", remote_path, str(target)],
                    check=True,
                    capture_output=True,
                )
                return SimpleNamespace(
                    failed_repos=[],
                    repo_mappings={repos[0]["url"]: SimpleNamespace(local_path=str(target))},
                )

            def get_llm(self, profile_name=None):
                return object()

        class FakeConversation:
            def __init__(self, agent, workspace, **kwargs):
                self.id = "conversation-err"
                self.execution_status = SimpleNamespace(value="error")

            def send_message(self, prompt):
                pass

            def run(self):
                pass

            def refresh_from_server(self):
                pass

            def close(self):
                pass

        fake_modules = {
            "openhands": types.ModuleType("openhands"),
            "openhands.sdk": types.ModuleType("openhands.sdk"),
            "openhands.sdk.automation": types.ModuleType("openhands.sdk.automation"),
            "openhands.tools": types.ModuleType("openhands.tools"),
            "openhands.tools.preset": types.ModuleType("openhands.tools.preset"),
            "openhands.tools.preset.default": types.ModuleType("openhands.tools.preset.default"),
            "openhands.workspace": types.ModuleType("openhands.workspace"),
        }
        fake_modules["openhands.sdk"].Conversation = FakeConversation
        fake_modules["openhands.sdk.automation"].automation_conversation_kwargs = lambda: {}
        fake_modules["openhands.tools.preset.default"].get_default_agent = (
            lambda llm, cli_mode=True: object()
        )
        fake_modules["openhands.workspace"].OpenHandsCloudWorkspace = FakeWorkspace

        original_modules = {name: sys.modules.get(name) for name in fake_modules}
        original_available = controller.sdk_available
        original_ensure = controller.ensure_sdk_runtime
        try:
            sys.modules.update(fake_modules)
            controller.sdk_available = lambda: True
            controller.ensure_sdk_runtime = lambda: None
            with self.assertRaises(controller.ControllerError) as caught:
                controller.run_development_session(
                    controller.Settings.from_env(base_env()), base_env()
                )
        finally:
            controller.sdk_available = original_available
            controller.ensure_sdk_runtime = original_ensure
            for name, module in original_modules.items():
                if module is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = module
        self.assertIn("did not finish", str(caught.exception))


class SdkProbeTests(unittest.TestCase):
    """The availability probe must answer, not raise, when the SDK is absent.

    Regression: `find_spec("openhands.sdk")` imports the parent package and
    raises ModuleNotFoundError when `openhands` is not installed. The first live
    run died there, before the re-exec into .venv, and reported
    "ModuleNotFoundError: No module named 'openhands'" instead of starting.
    """

    def test_availability_is_false_when_the_package_is_absent(self):
        try:
            import openhands.sdk  # noqa: F401
        except ImportError:
            pass
        else:
            self.skipTest("the OpenHands SDK is installed in this interpreter")
        self.assertFalse(controller.sdk_available())

    def test_availability_answers_false_when_the_probe_raises(self):
        with mock.patch.object(
            controller.importlib.util,
            "find_spec",
            side_effect=ModuleNotFoundError("No module named 'openhands'"),
        ):
            self.assertFalse(controller.sdk_available())

    def test_availability_still_reports_an_installed_sdk(self):
        with mock.patch.object(controller.importlib.util, "find_spec", return_value=object()):
            self.assertTrue(controller.sdk_available())

    def test_missing_run_local_environment_is_a_clear_error(self):
        with mock.patch.object(controller, "sdk_available", return_value=False), mock.patch.object(
            controller, "plugin_root", return_value=Path("/nonexistent-plugin-root")
        ):
            with self.assertRaises(controller.ControllerError) as caught:
                controller.ensure_sdk_runtime()
        self.assertIn("setup.sh", str(caught.exception))
