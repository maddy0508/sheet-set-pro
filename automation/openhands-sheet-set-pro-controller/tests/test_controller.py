"""Tests for the Sheet Set Pro automation controller.

Two rules shape this suite:

* Pure logic is tested directly, with no fakes.
* Anything that crosses a boundary (the sandbox shell, the Automation Service,
  the SDK) is tested against a stand-in that mirrors the surface the controller
  actually uses, so a wrong API name fails here instead of in a live run.
"""

from __future__ import annotations

import json
import sys
import types
import unittest
import urllib.error
import urllib.request
from contextlib import contextmanager
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import main as controller  # noqa: E402


# --------------------------------------------------------------------------- #
# Stand-ins
# --------------------------------------------------------------------------- #


class RecordingTransport:
    """Answers API calls from a routing table and records every request."""

    def __init__(self, routes: dict[tuple[str, str], tuple[int, dict]] | None = None) -> None:
        self.routes = routes or {}
        self.calls: list[tuple[str, str, dict | None]] = []

    def __call__(self, request: urllib.request.Request, timeout: float) -> tuple[int, bytes]:
        body = json.loads(request.data) if request.data else None
        self.calls.append((request.method, request.full_url, body))
        for (method, needle), (status, payload) in self.routes.items():
            if request.method == method and needle in request.full_url:
                return status, json.dumps(payload).encode()
        return 200, b"{}"

    def paths(self) -> list[str]:
        return [url for _, url, _ in self.calls]


class FakeCommandResult:
    def __init__(self, exit_code: int = 0, stdout: str = "", stderr: str = "") -> None:
        self.exit_code = exit_code
        self.stdout = stdout
        self.stderr = stderr


class FakeSandboxWorkspace:
    """A workspace whose shell answers from a matcher table."""

    sandbox_id = "sb-new"

    def __init__(self, answers: list[tuple[str, FakeCommandResult]] | None = None) -> None:
        self.answers = answers or []
        self.commands: list[str] = []
        self.clone_calls: list[list] = []
        self.clone_path = "/workspace/project/sheet-set-pro"

    def execute_command(self, command: str, timeout: float = 30.0) -> FakeCommandResult:
        self.commands.append(command)
        for needle, result in self.answers:
            if needle in command:
                if isinstance(result, list):
                    return result.pop(0) if len(result) > 1 else result[0]
                return result
        return FakeCommandResult(0, "")

    def get_llm(self):
        return "llm"

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False

    def clone_repos(self, repos):
        self.clone_calls.append(list(repos))
        mapping = types.SimpleNamespace(local_path=self.clone_path)
        return types.SimpleNamespace(failed_repos=[], repo_mappings={"repo": mapping})

    def ran(self, needle: str) -> bool:
        return any(needle in command for command in self.commands)


def sandbox(workspace: FakeSandboxWorkspace) -> controller.Sandbox:
    return controller.Sandbox(workspace)


def settings(**overrides) -> controller.Settings:
    values = dict(
        api_base="https://app.all-hands.dev/api/automation",
        api_key="test-key",
        automation_id="6ef0998d-470b-445c-b412-0b5c4a8828b1",
        run_id="run-1",
        repository="https://github.com/maddy0508/sheet-set-pro",
        branch="main",
        callback_url="https://app.all-hands.dev/api/automation/v1/runs/run-1/complete",
        callback_key="callback-key",
    )
    values.update(overrides)
    return controller.Settings(**values)


# --------------------------------------------------------------------------- #
# Report parsing
# --------------------------------------------------------------------------- #


class AgentReportTests(unittest.TestCase):
    def test_progress_trailer_is_parsed(self):
        report = controller.parse_agent_report(
            "Work done.\n\nOUTCOME: progress\nNEXT_TASK: add eaves overhang\n"
            "SUMMARY: implemented X and ran tests\n"
            "PR: https://github.com/maddy0508/sheet-set-pro/pull/21"
        )
        self.assertEqual(report.outcome, "progress")
        self.assertEqual(report.next_task, "add eaves overhang")
        self.assertIn("implemented X", report.summary)
        self.assertTrue(report.pr_url.endswith("/pull/21"))

    def test_progress_without_a_next_task_is_rejected(self):
        with self.assertRaises(controller.ReportError):
            controller.parse_agent_report("OUTCOME: progress\nSUMMARY: did things")

    def test_missing_outcome_is_rejected(self):
        with self.assertRaises(controller.ReportError):
            controller.parse_agent_report("I did some work but did not say how much.")

    def test_unknown_outcome_is_rejected(self):
        with self.assertRaises(controller.ReportError):
            controller.parse_agent_report("OUTCOME: mostly\nNEXT_TASK: x")

    def test_none_pull_request_is_normalised_to_empty(self):
        report = controller.parse_agent_report("OUTCOME: blocked\nSUMMARY: x\nPR: none")
        self.assertEqual(report.pr_url, "")

    def test_a_complete_trailer_is_accepted(self):
        report = controller.parse_agent_report(
            "OUTCOME: complete\nSUMMARY: everything is done\nNEXT_TASK: none"
        )
        self.assertEqual(report.outcome, "complete")


class FinalMessageTests(unittest.TestCase):
    @staticmethod
    def message(source: str, text: str):
        part = types.SimpleNamespace(text=text)
        return types.SimpleNamespace(
            source=source, llm_message=types.SimpleNamespace(content=[part])
        )

    def test_the_last_agent_message_wins(self):
        events = [
            self.message("user", "prompt with OUTCOME: progress copied in"),
            self.message("agent", "first answer"),
            self.message("agent", "final\nOUTCOME: blocked\nSUMMARY: cannot"),
            self.message("tool", "noise"),
        ]
        text = controller.final_agent_text(events)
        self.assertIn("OUTCOME: blocked", text)

    def test_a_prompt_alone_is_not_an_agent_message(self):
        events = [self.message("user", "OUTCOME: progress\nNEXT_TASK: fake")]
        with self.assertRaises(controller.ReportError):
            controller.final_agent_text(events)


# --------------------------------------------------------------------------- #
# Durable state
# --------------------------------------------------------------------------- #


class ControllerStateTests(unittest.TestCase):
    def test_round_trip_keeps_the_conversation_and_sandbox(self):
        state = controller.ControllerState(
            sandbox_id="sandbox-1",
            conversation_id="2d16488f-aa4b-41fe-a933-c4b256c9d3db",
            repo_path="/workspace/project/sheet-set-pro",
            next_task="next thing",
            runs=[{"run_id": "r1", "outcome": "progress"}],
        )
        restored = controller.ControllerState.from_json(
            json.loads(json.dumps(state.to_json()))
        )
        self.assertEqual(restored.sandbox_id, "sandbox-1")
        self.assertEqual(
            restored.conversation_id, "2d16488f-aa4b-41fe-a933-c4b256c9d3db"
        )
        self.assertEqual(restored.next_task, "next thing")
        self.assertEqual(restored.runs[0]["run_id"], "r1")

    def test_state_tolerates_missing_and_unknown_fields(self):
        restored = controller.ControllerState.from_json({"sandbox_id": "s", "future": 1})
        self.assertEqual(restored.sandbox_id, "s")
        self.assertIsNone(restored.conversation_id)
        self.assertEqual(restored.next_task, controller.SEED_TASK)

    def test_state_must_be_an_object(self):
        with self.assertRaises(controller.ControllerError):
            controller.ControllerState.from_json(["nope"])

    def test_run_history_is_bounded(self):
        state = controller.ControllerState()
        for index in range(40):
            state.record({"run_id": str(index)})
        self.assertEqual(len(state.runs), 20)
        self.assertEqual(state.runs[-1]["run_id"], "39")


class LeaseTests(unittest.TestCase):
    def test_a_fresh_lease_is_live(self):
        state = controller.ControllerState()
        state.take_lease("run-a", 600)
        self.assertTrue(state.lease_is_live())

    def test_an_expired_lease_is_not_live(self):
        state = controller.ControllerState()
        state.take_lease("run-a", -10)
        self.assertFalse(state.lease_is_live())

    def test_releasing_clears_the_lease(self):
        state = controller.ControllerState()
        state.take_lease("run-a", 600)
        state.release_lease()
        self.assertFalse(state.lease_is_live())
        self.assertEqual(state.lease_run_id, "")

    def test_a_corrupt_expiry_does_not_count_as_a_live_lease(self):
        state = controller.ControllerState(
            lease_run_id="run-a", lease_expires_at="soon"
        )
        self.assertFalse(state.lease_is_live())


class StatePersistenceTests(unittest.TestCase):
    def test_fresh_start_when_the_state_branch_is_missing(self):
        workspace = FakeSandboxWorkspace(
            [("git show FETCH_HEAD", FakeCommandResult(128, "", "not found"))]
        )
        state = controller.read_state(sandbox(workspace), "/repo", settings())
        self.assertIsNone(state.sandbox_id)
        self.assertEqual(state.next_task, controller.SEED_TASK)

    def test_stored_state_is_read_from_the_branch(self):
        stored = controller.ControllerState(
            sandbox_id="sb-9", conversation_id="conv-9", next_task="carry on"
        ).to_json()
        workspace = FakeSandboxWorkspace(
            [("git show FETCH_HEAD:controller-state.json", FakeCommandResult(0, json.dumps(stored)))]
        )
        state = controller.read_state(sandbox(workspace), "/repo", settings())
        self.assertEqual(state.sandbox_id, "sb-9")
        self.assertEqual(state.conversation_id, "conv-9")
        self.assertEqual(state.next_task, "carry on")

    def test_the_state_repository_is_cloned_inside_the_sandbox_with_a_token(self):
        workspace = FakeSandboxWorkspace()
        path = controller.prepare_state_repository(sandbox(workspace), settings(), "tok-123")
        self.assertEqual(path, controller.STATE_REPO_DIR)
        clone = next(c for c in workspace.commands if "git clone" in c)
        self.assertIn("x-access-token:tok-123@github.com/maddy0508/sheet-set-pro", clone)

    def test_a_clone_failure_never_prints_the_token(self):
        message = (
            "fatal: could not read Username for "
            "https://x-access-token:tok-123@github.com/maddy0508/sheet-set-pro.git"
        )
        workspace = FakeSandboxWorkspace(
            [("git clone", FakeCommandResult(128, "", message))]
        )
        with self.assertRaises(controller.ControllerError) as caught:
            controller.clone_repository(
                sandbox(workspace), settings(), "tok-123", "/tmp/x"
            )
        self.assertNotIn("tok-123", str(caught.exception))

    def test_without_a_token_the_plain_url_is_used(self):
        self.assertEqual(
            controller.authenticated_url(settings(), None),
            "https://github.com/maddy0508/sheet-set-pro",
        )

    def test_publishing_pushes_the_encoded_state_to_its_branch(self):
        workspace = FakeSandboxWorkspace()
        state = controller.ControllerState(
            sandbox_id="sb-1", conversation_id="conv-1", last_run_id="run-7"
        )
        controller.publish_state(sandbox(workspace), "/repo", settings(), state)

        script = next(c for c in workspace.commands if "git push" in c)
        self.assertIn("refs/heads/automation/state", script)
        self.assertIn("commit-tree", script)

        encoded = script.split("printf '%s' '")[1].split("'")[0]
        import base64

        decoded = json.loads(base64.b64decode(encoded))
        self.assertEqual(decoded["sandbox_id"], "sb-1")
        self.assertEqual(decoded["conversation_id"], "conv-1")
        self.assertEqual(decoded["last_run_id"], "run-7")


# --------------------------------------------------------------------------- #
# Repository identity
# --------------------------------------------------------------------------- #


class RepositoryTests(unittest.TestCase):
    def test_slug_handles_https_and_ssh_forms(self):
        self.assertEqual(
            controller.repository_slug(
                "https://github.com/maddy0508/sheet-set-pro.git"
            ),
            "maddy0508/sheet-set-pro",
        )
        self.assertEqual(
            controller.repository_slug("git@github.com:maddy0508/sheet-set-pro.git"),
            "maddy0508/sheet-set-pro",
        )

    def test_an_existing_working_copy_is_reused_and_never_recloned(self):
        workspace = FakeSandboxWorkspace()
        state = controller.ControllerState(repo_path="/workspace/project/sheet-set-pro")
        path = controller.ensure_repository(sandbox(workspace), settings(), state, None)
        self.assertEqual(path, "/workspace/project/sheet-set-pro")
        self.assertFalse(workspace.ran("git clone"), "an existing copy was re-cloned")

    def test_a_missing_working_copy_is_cloned_once(self):
        workspace = FakeSandboxWorkspace(
            [("test -d", FakeCommandResult(1))]
        )
        state = controller.ControllerState(repo_path="/workspace/project/sheet-set-pro")
        path = controller.ensure_repository(sandbox(workspace), settings(), state, None)
        self.assertEqual(path, "/workspace/project/sheet-set-pro")
        clones = [c for c in workspace.commands if "git clone" in c]
        self.assertEqual(len(clones), 1)
        self.assertIn("github.com/maddy0508/sheet-set-pro", clones[0])

    def test_the_working_branch_is_prepared_after_cloning(self):
        workspace = FakeSandboxWorkspace([("test -d", FakeCommandResult(1))])
        state = controller.ControllerState(
            repo_path="/workspace/project/sheet-set-pro",
            branch="openhands/autonomous-dev",
        )
        controller.ensure_repository(sandbox(workspace), settings(), state, None)
        self.assertTrue(
            any("checkout -q -B openhands/autonomous-dev" in c for c in workspace.commands)
        )
        self.assertTrue(any("config user.email" in c for c in workspace.commands))

    def test_the_working_copy_must_point_at_the_expected_repository(self):
        workspace = FakeSandboxWorkspace(
            [
                (
                    "remote get-url origin",
                    FakeCommandResult(0, "https://github.com/someone/else.git\n"),
                ),
            ]
        )
        with self.assertRaises(controller.ControllerError):
            controller.verify_repository(sandbox(workspace), "/repo", settings())

    def test_verification_reports_branch_and_tree_state(self):
        workspace = FakeSandboxWorkspace(
            [
                (
                    "remote get-url origin",
                    FakeCommandResult(
                        0, "git@github.com:maddy0508/sheet-set-pro.git\n"
                    ),
                ),
                (
                    "rev-parse --abbrev-ref HEAD",
                    FakeCommandResult(0, "openhands/autonomous-dev\n"),
                ),
                ("status --porcelain", FakeCommandResult(0, " M src/a.ts\n")),
                ("rev-parse --show-toplevel", FakeCommandResult(0, "/repo\n")),
                ("rev-parse HEAD", FakeCommandResult(0, "abc123\n")),
            ]
        )
        info = controller.verify_repository(sandbox(workspace), "/repo", settings())
        self.assertEqual(info["branch"], "openhands/autonomous-dev")
        self.assertEqual(info["dirty"], "M src/a.ts")
        self.assertEqual(info["head"], "abc123")


# --------------------------------------------------------------------------- #
# Evidence of real work
# --------------------------------------------------------------------------- #


class ProgressTests(unittest.TestCase):
    def _workspace(self, before: str, after: str, remotes: str):
        return FakeSandboxWorkspace(
            [
                ("rev-list --all", FakeCommandResult(0, after)),
                ("rev-list --remotes", FakeCommandResult(0, remotes)),
                ("rev-parse HEAD", FakeCommandResult(0, "head\n")),
                ("status --porcelain", FakeCommandResult(0, "")),
                ("fetch --all", FakeCommandResult(0, "")),
            ]
        )

    def test_a_pushed_commit_counts_as_progress(self):
        workspace = self._workspace("aaa\n", "aaa\nbbb\n", "bbb\n")
        report = controller.AgentReport("progress", "next", "summary", "")
        progress = controller.verify_progress(
            sandbox(workspace), "/repo", frozenset({"aaa"}), report, settings()
        )
        self.assertEqual(progress.pushed_commits, frozenset({"bbb"}))

    def test_an_unpushed_commit_is_not_progress(self):
        workspace = self._workspace("aaa\n", "aaa\nbbb\n", "aaa\n")
        report = controller.AgentReport("progress", "next", "summary", "")
        with self.assertRaises(controller.ProgressError):
            controller.verify_progress(
                sandbox(workspace), "/repo", frozenset({"aaa"}), report, settings()
            )

    def test_a_blocked_report_needs_no_commits(self):
        workspace = self._workspace("aaa\n", "aaa\n", "aaa\n")
        report = controller.AgentReport("blocked", "", "cannot proceed", "")
        progress = controller.verify_progress(
            sandbox(workspace), "/repo", frozenset({"aaa"}), report, settings()
        )
        self.assertFalse(progress.has_pushed_commit)

    def test_a_foreign_pull_request_is_rejected(self):
        workspace = self._workspace("aaa\n", "aaa\nbbb\n", "bbb\n")
        report = controller.AgentReport(
            "progress", "next", "summary", "https://github.com/other/repo/pull/1"
        )
        with self.assertRaises(controller.ReportError):
            controller.verify_progress(
                sandbox(workspace), "/repo", frozenset({"aaa"}), report, settings()
            )


class DecisionTests(unittest.TestCase):
    @staticmethod
    def progress(pushed: bool) -> controller.Progress:
        return controller.Progress(
            new_commits=frozenset({"b"}),
            pushed_commits=frozenset({"b"}) if pushed else frozenset(),
            head="b",
            dirty=False,
        )

    def test_progress_with_a_pushed_commit_dispatches(self):
        decision = controller.decide(
            controller.AgentReport("progress", "next", "s", ""),
            self.progress(True),
            False,
        )
        self.assertEqual(decision.action, "dispatch")

    def test_blocked_stops_the_loop(self):
        decision = controller.decide(
            controller.AgentReport("blocked", "", "s", ""), self.progress(False), False
        )
        self.assertEqual(decision.action, "stop")

    def test_complete_stops_the_loop(self):
        decision = controller.decide(
            controller.AgentReport("complete", "", "s", ""),
            self.progress(False),
            False,
        )
        self.assertEqual(decision.action, "stop")

    def test_complete_that_names_follow_up_work_keeps_going(self):
        """Finishing a task is progress: complete means the product is finished."""
        decision = controller.decide(
            controller.AgentReport("complete", "next", "s", ""),
            self.progress(True),
            False,
        )
        self.assertEqual(decision.action, "dispatch")

    def test_progress_without_a_push_stops_rather_than_looping(self):
        decision = controller.decide(
            controller.AgentReport("progress", "next", "s", ""),
            self.progress(False),
            False,
        )
        self.assertEqual(decision.action, "stop")

    def test_an_interrupted_run_with_progress_still_hands_over(self):
        decision = controller.decide(
            controller.AgentReport("progress", "next", "s", ""),
            self.progress(True),
            True,
        )
        self.assertEqual(decision.action, "dispatch")


# --------------------------------------------------------------------------- #
# Conversation identity
# --------------------------------------------------------------------------- #


class FakeConversationStats:
    class Metrics:
        accumulated_cost = 0.25

    def get_combined_metrics(self):
        return self.Metrics()


class FakeState:
    def __init__(self, events):
        self.events = events
        self.refreshed = 0
        self.execution_status = types.SimpleNamespace(value="FINISHED")

    def refresh_from_server(self):
        self.refreshed += 1


class FakeConversation:
    """Mirrors the RemoteConversation surface the controller relies on."""

    def __init__(self, conversation_id: str, events) -> None:
        self.id = conversation_id
        self.state = FakeState(events)
        self.conversation_stats = FakeConversationStats()
        self.messages: list[str] = []
        self.ran = 0
        self.closed = 0
        self.interrupted = 0

    def send_message(self, message: str) -> None:
        self.messages.append(message)

    def run(self, **_kwargs) -> None:
        self.ran += 1

    def stop(self) -> None:
        self.stopped = getattr(self, "stopped", 0) + 1

    def interrupt(self) -> None:
        self.interrupted += 1

    def close(self) -> None:
        self.closed += 1


class FakeRemoteConversation(FakeConversation):
    attached: list[str] = []

    @classmethod
    def attach(cls, workspace, conversation_id, callbacks=None):
        cls.attached.append(str(conversation_id))
        return cls(str(conversation_id), [])


def agent_event(text: str):
    part = types.SimpleNamespace(text=text)
    return types.SimpleNamespace(
        source="agent", llm_message=types.SimpleNamespace(content=[part])
    )


@contextmanager
def fake_sdk(*, attach_error: bool = False, conversation_id: str = "new-conversation-id"):
    """Install stand-in SDK modules for the duration of a test."""
    created: list[FakeConversation] = []
    events = [
        agent_event("OUTCOME: progress\nNEXT_TASK: next\nSUMMARY: done\nPR: none")
    ]

    def factory(**kwargs):
        instance = FakeConversation(conversation_id, events)
        instance.kwargs = kwargs
        created.append(instance)
        return instance

    class Remote(FakeRemoteConversation):
        @classmethod
        def attach(cls, workspace, conversation_id, callbacks=None):
            cls.attached.append(str(conversation_id))
            if attach_error:
                raise RuntimeError("404 Not Found")
            return cls(str(conversation_id), events)

    sdk = types.ModuleType("openhands.sdk")
    sdk.Conversation = factory
    sdk.RemoteConversation = Remote
    automation = types.ModuleType("openhands.sdk.automation")
    automation.automation_conversation_kwargs = lambda *a, **k: {}
    tools = types.ModuleType("openhands.tools.preset.default")
    tools.get_default_agent = lambda llm=None, cli_mode=True: "agent"

    modules = {
        "openhands": types.ModuleType("openhands"),
        "openhands.sdk": sdk,
        "openhands.sdk.automation": automation,
        "openhands.tools": types.ModuleType("openhands.tools"),
        "openhands.tools.preset": types.ModuleType("openhands.tools.preset"),
        "openhands.tools.preset.default": tools,
    }
    with mock.patch.dict(sys.modules, modules):
        yield created, Remote


@contextmanager
def fake_development_workspace(workspace):
    with mock.patch.object(
        controller, "open_development_workspace", return_value=workspace
    ):
        yield workspace


class SessionTests(unittest.TestCase):
    def setUp(self):
        FakeRemoteConversation.attached = []
        self.workspace_answers = [
            (
                "remote get-url origin",
                FakeCommandResult(
                    0, "https://github.com/maddy0508/sheet-set-pro.git\n"
                ),
            ),
            (
                "rev-parse --abbrev-ref HEAD",
                FakeCommandResult(0, "openhands/autonomous-dev\n"),
            ),
            ("status --porcelain", FakeCommandResult(0, "")),
            ("rev-parse --show-toplevel", FakeCommandResult(0, "/repo\n")),
            ("rev-parse HEAD", FakeCommandResult(0, "abc\n")),
            ("rev-list --all", FakeCommandResult(0, "aaa\n")),
            ("rev-list --remotes", FakeCommandResult(0, "aaa\n")),
            ("fetch --all", FakeCommandResult(0, "")),
            ("test -d /repo/.git", FakeCommandResult(0)),
        ]

    def _run(self, state, *, attach_error=False):
        workspace = FakeSandboxWorkspace(self.workspace_answers)
        development = FakeSandboxWorkspace(self.workspace_answers)
        progress = controller.Progress(frozenset(), frozenset(), "abc", False)
        with fake_sdk(attach_error=attach_error) as (created, Remote):
            with fake_development_workspace(development):
                with mock.patch.object(
                    controller, "verify_progress", return_value=progress
                ):
                    result = controller.run_development_session(
                        settings(), {}, state=state
                    )
        return result, created, Remote, development

    def test_the_first_run_creates_the_conversation_once(self):
        state = controller.ControllerState(repo_path="/repo")
        result, created, Remote, workspace = self._run(state)
        self.assertEqual(len(created), 1)
        self.assertEqual(Remote.attached, [])
        self.assertEqual(result.conversation_id, "new-conversation-id")
        self.assertFalse(created[0].kwargs["delete_on_close"])
        self.assertEqual(len(created[0].messages), 1)
        self.assertIn("THIS RUN'S TASK", created[0].messages[0])
        self.assertEqual(created[0].ran, 1)
        self.assertEqual(created[0].closed, 1)

    def test_a_later_run_attaches_to_the_same_conversation(self):
        state = controller.ControllerState(
            sandbox_id="sb-1",
            conversation_id="2d16488f-aa4b-41fe-a933-c4b256c9d3db",
            repo_path="/repo",
        )
        result, created, Remote, workspace = self._run(state)
        self.assertEqual(
            created, [], "a new conversation was created instead of resuming"
        )
        self.assertEqual(Remote.attached, ["2d16488f-aa4b-41fe-a933-c4b256c9d3db"])
        self.assertEqual(result.conversation_id, "2d16488f-aa4b-41fe-a933-c4b256c9d3db")
        self.assertEqual(workspace.clone_calls, [], "the repository was cloned again")

    def test_a_lost_conversation_never_becomes_a_new_one(self):
        state = controller.ControllerState(
            sandbox_id="sb-1", conversation_id="gone", repo_path="/repo"
        )
        with self.assertRaises(controller.ControllerError) as caught:
            self._run(state, attach_error=True)
        self.assertIn("Refusing to start a replacement", str(caught.exception))

    def test_the_prompt_carries_the_stored_task_and_rules(self):
        state = controller.ControllerState(
            repo_path="/repo", next_task="finish the roof outliner"
        )
        _result, created, _Remote, _workspace = self._run(state)
        prompt = created[0].messages[0]
        self.assertIn("finish the roof outliner", prompt)
        self.assertIn("operator validates", prompt)
        self.assertIn("Xero", prompt)
        self.assertIn("OUTCOME: progress|blocked|complete", prompt)


# --------------------------------------------------------------------------- #
# Orchestration
# --------------------------------------------------------------------------- #

    def test_the_pointers_are_published_before_the_turn_runs(self):
        state = controller.ControllerState()
        published: list[controller.ControllerState] = []
        workspace = FakeSandboxWorkspace(self.workspace_answers)
        development = FakeSandboxWorkspace(self.workspace_answers)
        events = [
            agent_event(
                "OUTCOME: progress\nNEXT_TASK: next task\nSUMMARY: did it\nPR: none"
            )
        ]

        def sink(current: controller.ControllerState) -> None:
            published.append(
                controller.ControllerState(
                    sandbox_id=current.sandbox_id,
                    conversation_id=current.conversation_id,
                )
            )

        with fake_sdk():
            with fake_development_workspace(development):
                with mock.patch.object(
                    controller,
                    "verify_progress",
                    return_value=controller.Progress(
                        frozenset(), frozenset(), "abc", False
                    ),
                ):
                    controller.run_development_session(
                        settings(), {}, state=state, state_sink=sink
                    )

        self.assertEqual(len(published), 1)
        self.assertEqual(published[0].conversation_id, "new-conversation-id")
        self.assertTrue(published[0].sandbox_id)



class OrchestrationTests(unittest.TestCase):
    def _main(self, transport, state, *, result=None, runner_error=None):
        def fake_runner(settings, env, *, state, state_sink=None):
            if runner_error:
                raise runner_error
            return result

        with mock.patch.object(
            controller, "ensure_sdk_runtime"
        ), mock.patch.object(
            controller, "prepare_state_repository", return_value="/repo"
        ), mock.patch.object(controller, "read_state", return_value=state), mock.patch.object(
            controller, "publish_state"
        ) as publish, mock.patch.object(
            controller, "open_run_workspace"
        ) as open_workspace:
            open_workspace.return_value.__enter__.return_value = FakeSandboxWorkspace()
            open_workspace.return_value.__exit__.return_value = False
            code = controller.main(
                environ={
                    "OPENHANDS_API_KEY": "test-key",
                    "AUTOMATION_EVENT_PAYLOAD": json.dumps(
                        {"automation_id": settings().automation_id}
                    ),
                    "AUTOMATION_RUN_ID": "run-1",
                    "AUTOMATION_CALLBACK_URL": (
                        "https://app.all-hands.dev/api/automation/v1/runs/run-1/complete"
                    ),
                    "AUTOMATION_API_URL": "https://app.all-hands.dev/api/automation",
                },
                transport=transport,
                session_runner=fake_runner,
            )
        return code, publish

    @staticmethod
    def session_result(outcome="progress", pushed=True):
        return controller.SessionResult(
            report=controller.AgentReport(outcome, "next task", "summary", ""),
            progress=controller.Progress(
                frozenset({"b"}),
                frozenset({"b"}) if pushed else frozenset(),
                "b",
                False,
            ),
            conversation_id="conv-1",
            cost=0.5,
            repository_path="/repo",
        )

    def test_progress_publishes_state_dispatches_and_completes(self):
        transport = RecordingTransport(
            {("POST", "/dispatch"): (201, {"id": "run-2", "status": "PENDING"})}
        )
        code, publish = self._main(
            transport, controller.ControllerState(), result=self.session_result()
        )
        self.assertEqual(code, 0)
        publish.assert_called_once()
        self.assertTrue(any("dispatch" in path for path in transport.paths()))
        self.assertTrue(any("/complete" in path for path in transport.paths()))

    def test_blocked_stops_without_dispatching(self):
        transport = RecordingTransport()
        code, _publish = self._main(
            transport,
            controller.ControllerState(),
            result=self.session_result(outcome="blocked", pushed=False),
        )
        self.assertEqual(code, 0)
        self.assertFalse(any("dispatch" in path for path in transport.paths()))
        self.assertTrue(any("/complete" in path for path in transport.paths()))

    def test_another_active_run_makes_this_one_stand_down(self):
        transport = RecordingTransport(
            {
                ("GET", "/runs"): (
                    200,
                    {"runs": [{"id": "other", "status": "RUNNING"}], "total": 1},
                )
            }
        )
        code, _publish = self._main(transport, controller.ControllerState())
        self.assertEqual(code, 0)
        self.assertFalse(any("dispatch" in path for path in transport.paths()))
        self.assertTrue(any("/complete" in path for path in transport.paths()))

    def test_a_live_lease_from_another_run_makes_this_one_stand_down(self):
        state = controller.ControllerState()
        state.take_lease("someone-else", 600)
        transport = RecordingTransport()
        code, publish = self._main(transport, state, result=self.session_result())
        self.assertEqual(code, 0)
        publish.assert_not_called()
        self.assertFalse(any("dispatch" in path for path in transport.paths()))

    def test_a_failure_reports_failure_and_keeps_the_conversation(self):
        transport = RecordingTransport()
        state = controller.ControllerState(sandbox_id="sb-1", conversation_id="conv-1")
        code, publish = self._main(
            transport, state, runner_error=controller.ControllerError("boom")
        )
        self.assertEqual(code, 1)
        publish.assert_called_once()
        self.assertEqual(state.conversation_id, "conv-1")
        self.assertEqual(state.sandbox_id, "sb-1")
        self.assertEqual(state.consecutive_failures, 1)
        self.assertFalse(state.lease_is_live())
        complete = [body for method, url, body in transport.calls if "/complete" in url]
        self.assertEqual(complete[-1]["status"], "FAILED")

    def test_the_run_local_interpreter_is_chosen_before_any_sdk_import(self):
        """A missing SDK must not surface as a ModuleNotFoundError from main()."""
        order: list[str] = []
        transport = RecordingTransport()

        def fake_ensure() -> None:
            order.append("ensure_sdk_runtime")

        def fake_open(settings, env):
            order.append("open_run_workspace")
            raise controller.ControllerError("stop here")

        with mock.patch.object(controller, "ensure_sdk_runtime", fake_ensure), \
                mock.patch.object(controller, "open_run_workspace", fake_open):
            code = controller.main(
                environ={
                    "OPENHANDS_API_KEY": "test-key",
                    "AUTOMATION_EVENT_PAYLOAD": json.dumps(
                        {"automation_id": settings().automation_id}
                    ),
                    "AUTOMATION_RUN_ID": "run-1",
                    "AUTOMATION_CALLBACK_URL": (
                        "https://app.all-hands.dev/api/automation/v1/runs/run-1/complete"
                    ),
                    "AUTOMATION_API_URL": "https://app.all-hands.dev/api/automation",
                },
                transport=transport,
            )
        self.assertEqual(order, ["ensure_sdk_runtime", "open_run_workspace"])
        self.assertEqual(code, 1)
        self.assertTrue(any("/complete" in path for path in transport.paths()))

    def test_the_stored_task_is_carried_forward(self):
        transport = RecordingTransport()
        state = controller.ControllerState(next_task="old task")
        result = self.session_result()
        result.report = controller.AgentReport("progress", "brand new task", "s", "")
        self._main(transport, state, result=result)
        self.assertEqual(state.next_task, "brand new task")


# --------------------------------------------------------------------------- #
# API contract, redaction, callbacks, settings
# --------------------------------------------------------------------------- #


class ApiContractTests(unittest.TestCase):
    def test_routes_are_built_under_the_service_version(self):
        transport = RecordingTransport()
        controller.ApiClient(
            api_base="https://app.all-hands.dev/api/automation",
            api_key="k",
            transport=transport,
        ).list_runs("auto-1")
        self.assertEqual(
            transport.calls[0][1],
            "https://app.all-hands.dev/api/automation/v1/auto-1/runs?limit=20",
        )

    def test_dispatch_uses_the_documented_route(self):
        transport = RecordingTransport(
            {("POST", "/dispatch"): (201, {"id": "run-1", "status": "PENDING"})}
        )
        controller.ApiClient(
            api_base="https://app.all-hands.dev/api/automation",
            api_key="k",
            transport=transport,
        ).dispatch("auto-1")
        self.assertEqual(transport.calls[0][0], "POST")
        self.assertTrue(transport.calls[0][1].endswith("/v1/auto-1/dispatch"))

    def test_a_skipped_successor_is_retried_rather_than_treated_as_started(self):
        replies = [
            (200, json.dumps({"id": "run-1", "status": "SKIPPED"}).encode()),
            (200, json.dumps({"id": "run-2", "status": "PENDING"}).encode()),
        ]
        seen = []

        def transport(request, timeout):
            seen.append(request.full_url)
            return replies[len(seen) - 1]

        with mock.patch.object(controller, "DISPATCH_RETRY_DELAY_SECONDS", 0):
            result = controller.ApiClient(
                api_base="https://app.all-hands.dev/api/automation",
                api_key="k",
                transport=transport,
            ).dispatch("auto-1")

        self.assertEqual(result["id"], "run-2")
        self.assertEqual(len(seen), 2)

    def test_a_daily_sandbox_limit_refusal_is_not_retried(self):
        """The org cannot start another sandbox today; three dispatches change nothing."""
        seen = []

        def transport(request, timeout):
            seen.append(request.full_url)
            return 201, json.dumps(
                {
                    "id": "run-1",
                    "status": "SKIPPED",
                    "status_detail": {
                        "kind": "daily_sandbox_limit",
                        "detail": "Usage limit reached. Request a quota increase.",
                        "transient": False,
                    },
                }
            ).encode()

        with mock.patch.object(controller, "DISPATCH_RETRY_DELAY_SECONDS", 0):
            with self.assertRaises(controller.ControllerError) as caught:
                controller.ApiClient(
                    api_base="https://app.all-hands.dev/api/automation",
                    api_key="k",
                    transport=transport,
                ).dispatch("auto-1")

        self.assertEqual(len(seen), 1)
        message = str(caught.exception)
        self.assertIn("daily_sandbox_limit", message)
        self.assertIn("quota", message.lower())

    def test_a_response_marked_not_transient_is_not_retried(self):
        seen = []

        def transport(request, timeout):
            seen.append(request.full_url)
            return 200, json.dumps(
                {
                    "id": "run-1",
                    "status": "SKIPPED",
                    "status_detail": {"kind": "automation_inactive", "detail": "Automation is paused.", "transient": False},
                }
            ).encode()

        with mock.patch.object(controller, "DISPATCH_RETRY_DELAY_SECONDS", 0):
            with self.assertRaises(controller.ControllerError) as caught:
                controller.ApiClient(
                    api_base="https://app.all-hands.dev/api/automation",
                    api_key="k",
                    transport=transport,
                ).dispatch("auto-1")

        self.assertEqual(len(seen), 1)
        self.assertIn("automation_inactive", str(caught.exception))

    def test_a_transient_refusal_is_retried_and_the_next_dispatch_is_returned(self):
        replies = [
            (
                200,
                {
                    "id": "run-1",
                    "status": "SKIPPED",
                    "status_detail": {"kind": "slot_closing", "detail": "Previous run still closing.", "transient": True},
                },
            ),
            (201, {"id": "run-2", "status": "PENDING", "status_detail": None}),
        ]
        seen = []

        def transport(request, timeout):
            seen.append(request.full_url)
            return 200, json.dumps(replies[len(seen) - 1][1]).encode()

        with mock.patch.object(controller, "DISPATCH_RETRY_DELAY_SECONDS", 0):
            result = controller.ApiClient(
                api_base="https://app.all-hands.dev/api/automation",
                api_key="k",
                transport=transport,
            ).dispatch("auto-1")

        self.assertEqual(result["id"], "run-2")
        self.assertEqual(result["status"], "PENDING")
        self.assertEqual(len(seen), 2)

    def test_exhausting_the_budget_names_the_service_reason(self):
        def transport(request, timeout):
            return 200, json.dumps(
                {
                    "id": "run-1",
                    "status": "SKIPPED",
                    "status_detail": {"kind": "slot_closing", "detail": "Previous run still closing.", "transient": True},
                }
            ).encode()

        with mock.patch.object(controller, "DISPATCH_RETRY_DELAY_SECONDS", 0):
            with self.assertRaises(controller.ControllerError) as caught:
                controller.ApiClient(
                    api_base="https://app.all-hands.dev/api/automation",
                    api_key="k",
                    transport=transport,
                ).dispatch("auto-1")

        message = str(caught.exception)
        self.assertIn("slot_closing", message)
        self.assertIn("Previous run still closing.", message)

    def test_an_accepted_dispatch_without_a_run_status_is_not_success(self):
        """201 means the request was accepted, not that a run exists."""
        seen = []

        def transport(request, timeout):
            seen.append(request.full_url)
            return 201, b"{}"

        with mock.patch.object(controller, "DISPATCH_RETRY_DELAY_SECONDS", 0):
            with self.assertRaises(controller.ControllerError):
                controller.ApiClient(
                    api_base="https://app.all-hands.dev/api/automation",
                    api_key="k",
                    transport=transport,
                ).dispatch("auto-1")

        self.assertEqual(len(seen), controller.MAX_DISPATCH_ATTEMPTS)

    def test_a_skip_without_a_status_detail_is_retried_but_never_returned(self):
        replies = [
            {"id": "run-1", "status": "SKIPPED"},
            {"id": "run-2", "status": "SKIPPED"},
            {"id": "run-3", "status": "PENDING"},
        ]
        seen = []

        def transport(request, timeout):
            seen.append(request.full_url)
            return 200, json.dumps(replies[len(seen) - 1]).encode()

        with mock.patch.object(controller, "DISPATCH_RETRY_DELAY_SECONDS", 0):
            result = controller.ApiClient(
                api_base="https://app.all-hands.dev/api/automation",
                api_key="k",
                transport=transport,
            ).dispatch("auto-1")

        self.assertEqual(result["id"], "run-3")
        self.assertEqual(len(seen), 3)

    def test_dispatch_gives_up_when_every_successor_is_skipped(self):
        def transport(request, timeout):
            return 200, json.dumps({"id": "run-1", "status": "SKIPPED"}).encode()

        with mock.patch.object(controller, "DISPATCH_RETRY_DELAY_SECONDS", 0):
            with self.assertRaises(controller.ControllerError):
                controller.ApiClient(
                    api_base="https://app.all-hands.dev/api/automation",
                    api_key="k",
                    transport=transport,
                ).dispatch("auto-1")

    def test_a_client_error_is_not_retried(self):
        for status in (400, 401, 403, 404):
            with self.subTest(status=status):
                seen = []

                def transport(request, timeout):
                    seen.append(request.full_url)
                    return status, json.dumps({"message": "no"}).encode()

                with mock.patch.object(controller, "DISPATCH_RETRY_DELAY_SECONDS", 0):
                    with self.assertRaises(controller.HttpError) as caught:
                        controller.ApiClient(
                            api_base="https://app.all-hands.dev/api/automation",
                            api_key="k",
                            transport=transport,
                        ).dispatch("auto-1")

                self.assertEqual(len(seen), 1)
                self.assertEqual(caught.exception.status, status)
                self.assertIn("no", str(caught.exception))

    def test_a_server_error_is_retried_within_the_limit(self):
        for status in (500, 503):
            with self.subTest(status=status):
                seen = []

                def transport(request, timeout):
                    seen.append(request.full_url)
                    return status, b"upstream unavailable"

                with mock.patch.object(controller, "DISPATCH_RETRY_DELAY_SECONDS", 0):
                    with self.assertRaises(controller.HttpError) as caught:
                        controller.ApiClient(
                            api_base="https://app.all-hands.dev/api/automation",
                            api_key="k",
                            transport=transport,
                        ).dispatch("auto-1")

                self.assertEqual(len(seen), controller.MAX_DISPATCH_ATTEMPTS)
                self.assertEqual(caught.exception.status, status)

    def test_a_server_error_that_clears_is_dispatched(self):
        replies = [(503, b"busy"), (201, json.dumps({"id": "run-2", "status": "PENDING"}).encode())]
        seen = []

        def transport(request, timeout):
            seen.append(request.full_url)
            return replies[len(seen) - 1]

        with mock.patch.object(controller, "DISPATCH_RETRY_DELAY_SECONDS", 0):
            result = controller.ApiClient(
                api_base="https://app.all-hands.dev/api/automation",
                api_key="k",
                transport=transport,
            ).dispatch("auto-1")

        self.assertEqual(result["id"], "run-2")
        self.assertEqual(len(seen), 2)

    def test_a_transport_failure_is_retried_within_the_limit(self):
        seen = []

        def transport(request, timeout):
            seen.append(request.full_url)
            raise urllib.error.URLError("name resolution failed")

        with mock.patch.object(controller, "DISPATCH_RETRY_DELAY_SECONDS", 0):
            with self.assertRaises(controller.TransportError):
                controller.ApiClient(
                    api_base="https://app.all-hands.dev/api/automation",
                    api_key="k",
                    transport=transport,
                ).dispatch("auto-1")

        self.assertEqual(len(seen), controller.MAX_DISPATCH_ATTEMPTS)

    def test_a_transport_failure_that_clears_is_dispatched(self):
        seen = []

        def transport(request, timeout):
            seen.append(request.full_url)
            if len(seen) == 1:
                raise TimeoutError("timed out")
            return 201, json.dumps({"id": "run-3", "status": "RUNNING"}).encode()

        with mock.patch.object(controller, "DISPATCH_RETRY_DELAY_SECONDS", 0):
            result = controller.ApiClient(
                api_base="https://app.all-hands.dev/api/automation",
                api_key="k",
                transport=transport,
            ).dispatch("auto-1")

        self.assertEqual(result["id"], "run-3")
        self.assertEqual(result["status"], "RUNNING")
        self.assertEqual(len(seen), 2)

    def test_a_running_run_confirms_the_dispatch(self):
        transport = RecordingTransport(
            {("POST", "/dispatch"): (201, {"id": "run-4", "status": "RUNNING"})}
        )
        result = controller.ApiClient(
            api_base="https://app.all-hands.dev/api/automation",
            api_key="k",
            transport=transport,
        ).dispatch("auto-1")
        self.assertEqual(result["status"], "RUNNING")
        self.assertEqual(len(transport.calls), 1)

    def test_requests_use_bearer_authentication(self):
        seen = {}

        def transport(request, timeout):
            seen["auth"] = request.headers.get("Authorization")
            return 200, b"{}"

        controller.ApiClient(
            api_base="https://app.all-hands.dev/api/automation",
            api_key="secret-key",
            transport=transport,
        ).list_runs("auto-1")
        self.assertEqual(seen["auth"], "Bearer secret-key")


class RedactionTests(unittest.TestCase):
    def test_bearer_tokens_and_clone_credentials_are_scrubbed(self):
        text = "Authorization: Bearer abc123 https://user:pw@github.com/x/y.git"
        scrubbed = controller.redact(text)
        self.assertNotIn("abc123", scrubbed)
        self.assertNotIn("user:pw", scrubbed)


class CallbackTests(unittest.TestCase):
    def test_only_one_callback_is_ever_sent(self):
        transport = RecordingTransport()
        ledger = controller.CallbackLedger(
            url="https://app.all-hands.dev/api/automation/v1/runs/r/complete",
            key="k",
            run_id="r",
            transport=transport,
        )
        self.assertTrue(ledger.send("COMPLETED"))
        self.assertFalse(ledger.send("FAILED"))
        self.assertEqual(len(transport.calls), 1)


class SettingsTests(unittest.TestCase):
    def test_missing_api_key_fails(self):
        with self.assertRaises(controller.ControllerError):
            controller.Settings.from_env({"AUTOMATION_EVENT_PAYLOAD": "{}"})

    def test_budget_and_lease_can_be_tuned(self):
        parsed = controller.Settings.from_env(
            {
                "OPENHANDS_API_KEY": "k",
                "AUTOMATION_EVENT_PAYLOAD": json.dumps({"automation_id": "a"}),
                "AUTOMATION_RUN_ID": "r",
                "AUTOMATION_CALLBACK_URL": "https://x/complete",
                "SHEET_SET_PRO_CONVERSATION_BUDGET_SECONDS": "900",
                "SHEET_SET_PRO_LEASE_SECONDS": "1200",
            }
        )
        self.assertEqual(parsed.conversation_budget_seconds, 900.0)
        self.assertEqual(parsed.lease_seconds, 1200.0)

    def test_a_non_numeric_budget_is_rejected(self):
        with self.assertRaises(controller.ControllerError):
            controller.Settings.from_env(
                {
                    "OPENHANDS_API_KEY": "k",
                    "AUTOMATION_EVENT_PAYLOAD": json.dumps({"automation_id": "a"}),
                    "AUTOMATION_RUN_ID": "r",
                    "AUTOMATION_CALLBACK_URL": "https://x/complete",
                    "SHEET_SET_PRO_LEASE_SECONDS": "soon",
                }
            )


class SdkProbeTests(unittest.TestCase):
    """The availability probe must answer, not raise, when the SDK is absent."""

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


if __name__ == "__main__":
    unittest.main()
