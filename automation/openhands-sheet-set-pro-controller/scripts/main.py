#!/usr/bin/env python3
"""Self-dispatching OpenHands Cloud automation controller for Sheet Set Pro.

One run of this script does exactly one thing: it starts one AI development
conversation against a clone of the Sheet Set Pro repository, verifies that the
conversation produced and pushed real work, and then dispatches the *next* run
of the same automation. The hourly cron schedule is only a recovery net for the
case where a run dies before it can dispatch its successor.

Design notes that matter for correctness (all verified against the automation
service source and the SDK, see README):

* The controller owns the completion callback. The SDK workspace posts its own
  ``COMPLETED``/``FAILED`` callback in ``__exit__`` before the controller has
  verified anything, and a run that has reached a terminal state cannot be
  corrected (``/complete`` answers 409 afterwards). ``hidden_env`` removes
  ``AUTOMATION_CALLBACK_URL`` for the duration of the workspace so exactly one
  callback is sent, by ``CallbackLedger``, with the verified status.
* The Automation Service base URL comes from ``AUTOMATION_API_URL``, which the
  dispatcher sets to the service root (``.../api/automation``); the REST routes
  live under ``{AUTOMATION_API_URL}/v1``. Guessing the host instead breaks on
  Enterprise installations with a different prefix.
* A completed conversation is not evidence of work. Progress requires new
  commits, at least one of them reachable from a remote-tracking ref (so the
  push actually landed), a pull request URL for this repository, and a
  ``next_task``.
"""

from __future__ import annotations

import importlib.util
import json
import logging
import os
import re
import subprocess
import sys
import traceback
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterator, Mapping, Sequence

LOG = logging.getLogger("sheet-set-pro.controller")

REPORT_RELATIVE_PATH = ".openhands/autonomous-run-result.json"
AUTOMATION_API_VERSION = "v1"
DEFAULT_HOST = "https://app.all-hands.dev"
DEFAULT_REPOSITORY = "https://github.com/maddy0508/sheet-set-pro"
DEFAULT_BRANCH = "main"

MAX_DISPATCH_ATTEMPTS = 3
DISPATCH_RETRY_DELAY_SECONDS = 5
HTTP_TIMEOUT_SECONDS = 45.0

ACTIVE_RUN_STATUSES = frozenset({"PENDING", "RUNNING"})
ACCEPTED_OUTCOMES = frozenset({"progress", "blocked", "complete"})
TERMINAL_SUCCESS = "COMPLETED"
TERMINAL_FAILURE = "FAILED"

# Values that must never appear in a log line, an exception, or a callback body.
SECRET_ENV_NAMES = (
    "OPENHANDS_API_KEY",
    "AUTOMATION_CALLBACK_API_KEY",
    "SESSION_API_KEY",
    "OH_SESSION_API_KEYS_0",
)

Transport = Callable[[urllib.request.Request, float], "tuple[int, bytes]"]
SessionRunner = Callable[["Settings", Mapping[str, str]], "SessionResult"]


class ControllerError(RuntimeError):
    """A failure the operator must know about. Message text is already redacted."""


class ReportError(ControllerError):
    """The agent's result report is missing, malformed, or not credible."""


class ProgressError(ControllerError):
    """The run claimed progress that the repository does not support."""


# --------------------------------------------------------------------------- #
# Redaction
# --------------------------------------------------------------------------- #


_TOKEN_IN_URL = re.compile(r"//[^/@\s]+:[^/@\s]+@")
_BEARER = re.compile(r"(?i)\b(bearer)\s+[A-Za-z0-9._\-]+")
_GITHUB_TOKEN_PREFIX = re.compile(r"\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]+")
_AUTH_HEADER = re.compile(r"(?i)\b(authorization|x-session-api-key)\b\s*[:=]\s*[^\n]*")


def redact(text: str, secrets: Sequence[str] = ()) -> str:
    """Strip credentials from arbitrary text before logging or reporting it.

    Covers the three ways a key leaks in practice: a secret value known to this
    process, a credential embedded in a clone URL, and a header echoed back by a
    server or a failing command.
    """
    if not text:
        return ""
    for secret in secrets:
        if secret and len(secret) >= 8:
            text = text.replace(secret, "***")
    text = _AUTH_HEADER.sub(r"\1: ***", text)
    text = _BEARER.sub(r"\1 ***", text)
    text = _TOKEN_IN_URL.sub("//***@", text)
    text = _GITHUB_TOKEN_PREFIX.sub("***", text)
    return text


def known_secrets(environ: Mapping[str, str] | None = None) -> list[str]:
    env = os.environ if environ is None else environ
    return [env[name] for name in SECRET_ENV_NAMES if env.get(name)]


class RedactingFilter(logging.Filter):
    """Defence in depth: redact secrets from every log record, whatever logs it."""

    def __init__(self, secrets: Sequence[str]) -> None:
        super().__init__()
        self._secrets = [s for s in secrets if s and len(s) >= 8]

    def filter(self, record: logging.LogRecord) -> bool:
        record.msg = redact(str(record.getMessage()), self._secrets)
        record.args = ()
        return True


def configure_logging(environ: Mapping[str, str] | None = None) -> None:
    env = os.environ if environ is None else environ
    logging.basicConfig(
        level=getattr(logging, env.get("LOG_LEVEL", "INFO").upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(message)s",
        stream=sys.stderr,
    )
    root = logging.getLogger()
    for handler in root.handlers:
        handler.addFilter(RedactingFilter(known_secrets(env)))


# --------------------------------------------------------------------------- #
# Environment
# --------------------------------------------------------------------------- #


@contextmanager
def hidden_env(names: Sequence[str], environ: Mapping[str, str] | None = None) -> Iterator[None]:
    """Temporarily remove variables from ``os.environ``, restoring them after.

    Used around the SDK workspace so its ``__exit__`` hook cannot post a
    completion callback that disagrees with the controller's verified result.
    """
    env = os.environ if environ is None else environ
    saved = {name: env.pop(name) for name in names if name in env}  # type: ignore[union-attr]
    try:
        yield
    finally:
        env.update(saved)  # type: ignore[union-attr]


def require(env: Mapping[str, str], name: str) -> str:
    value = (env.get(name) or "").strip()
    if not value:
        raise ControllerError(f"Required environment variable is missing: {name}")
    return value


def resolve_api_base(env: Mapping[str, str]) -> str:
    """Return the Automation Service root, without the ``/v1`` suffix.

    ``AUTOMATION_API_URL`` is authoritative because the dispatcher sets it to
    the service root actually serving this run. The host-based fallback exists
    for manual test dispatches from a shell.
    """
    explicit = (env.get("AUTOMATION_API_URL") or "").strip()
    if explicit:
        return explicit.rstrip("/")
    host = (env.get("OPENHANDS_HOST") or DEFAULT_HOST).strip().rstrip("/")
    return f"{host}/api/automation"


def build_api_url(api_base: str, path: str) -> str:
    if not path.startswith("/"):
        raise ControllerError(f"API path must start with '/': {path!r}")
    return f"{api_base.rstrip('/')}/{AUTOMATION_API_VERSION}{path}"


def load_plugin_config(env: Mapping[str, str]) -> dict[str, Any]:
    """Read the automation's form config.

    The automation service delivers plugin config as a JSON file at
    ``AUTOMATION_CONFIG_PATH``; it is not exported as environment variables.
    Environment variables of the same name are still honoured so a run can be
    started by hand from a shell.
    """
    config: dict[str, Any] = {}
    config_path = env.get("AUTOMATION_CONFIG_PATH")
    if config_path and Path(config_path).is_file():
        try:
            loaded = json.loads(Path(config_path).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ControllerError(
                f"Plugin config at AUTOMATION_CONFIG_PATH is unreadable: {type(exc).__name__}"
            ) from exc
        if isinstance(loaded, dict):
            config = loaded
    return config


def first_non_empty(*values: Any) -> str:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


# --------------------------------------------------------------------------- #
# Settings
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class Settings:
    api_base: str
    api_key: str
    automation_id: str
    run_id: str
    repository: str
    branch: str
    callback_url: str
    callback_key: str

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> "Settings":
        env = os.environ if env is None else env

        api_key = require(env, "OPENHANDS_API_KEY")

        payload_raw = require(env, "AUTOMATION_EVENT_PAYLOAD")
        try:
            payload = json.loads(payload_raw)
        except json.JSONDecodeError as exc:
            raise ControllerError(
                "AUTOMATION_EVENT_PAYLOAD is not valid JSON"
            ) from exc
        if not isinstance(payload, dict):
            raise ControllerError("AUTOMATION_EVENT_PAYLOAD must be a JSON object")
        automation_id = str(payload.get("automation_id") or "").strip()
        if not automation_id:
            raise ControllerError(
                "AUTOMATION_EVENT_PAYLOAD did not contain automation_id"
            )

        config = load_plugin_config(env)
        repository = first_non_empty(
            env.get("SHEET_SET_PRO_REPOSITORY"),
            config.get("SHEET_SET_PRO_REPOSITORY"),
            DEFAULT_REPOSITORY,
        )
        branch = first_non_empty(
            env.get("SHEET_SET_PRO_BRANCH"),
            config.get("SHEET_SET_PRO_BRANCH"),
            DEFAULT_BRANCH,
        )

        callback_url = (env.get("AUTOMATION_CALLBACK_URL") or "").strip()
        if not callback_url:
            raise ControllerError("AUTOMATION_CALLBACK_URL is missing")
        # The dispatcher sets AUTOMATION_CALLBACK_API_KEY to the per-user key in
        # cloud mode and to the installation key in local mode. OPENHANDS_API_KEY
        # is the same per-user key, so it is a safe fallback, never a substitute
        # for a different credential.
        callback_key = (env.get("AUTOMATION_CALLBACK_API_KEY") or api_key).strip()

        return cls(
            api_base=resolve_api_base(env),
            api_key=api_key,
            automation_id=automation_id,
            run_id=require(env, "AUTOMATION_RUN_ID"),
            repository=repository,
            branch=branch,
            callback_url=callback_url,
            callback_key=callback_key,
        )


# --------------------------------------------------------------------------- #
# Automation Service client
# --------------------------------------------------------------------------- #


def default_transport(request: urllib.request.Request, timeout: float) -> tuple[int, bytes]:
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return int(response.status), response.read()
    except urllib.error.HTTPError as exc:  # 4xx/5xx are answers, not crashes
        return int(exc.code), exc.read()


def _decode(raw: bytes) -> Any:
    if not raw:
        return {}
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return raw.decode("utf-8", errors="replace")[:500]


@dataclass
class ApiClient:
    api_base: str
    api_key: str
    transport: Transport = default_transport
    timeout: float = HTTP_TIMEOUT_SECONDS
    secrets: Sequence[str] = ()

    def request(self, method: str, path: str, payload: dict[str, Any] | None = None) -> Any:
        url = build_api_url(self.api_base, path)
        body = None
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Accept": "application/json",
            "User-Agent": "sheet-set-pro-controller/1.0",
        }
        if payload is not None:
            body = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"

        request = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            status, raw = self.transport(request, self.timeout)
        except Exception as exc:  # network, DNS, TLS
            raise ControllerError(
                f"{method} {url.split('?')[0]} failed: {type(exc).__name__}"
            ) from None

        if not 200 <= status < 300:
            detail = redact(str(_decode(raw)), self.secrets)[:300]
            raise ControllerError(f"{method} {url.split('?')[0]} returned {status}: {detail}")
        return _decode(raw)

    def list_runs(self, automation_id: str, limit: int = 20) -> list[dict[str, Any]]:
        payload = self.request(
            "GET",
            f"/{urllib.parse.quote(automation_id, safe='')}/runs?limit={int(limit)}",
        )
        return parse_runs(payload)

    def set_active(self, automation_id: str, active: bool) -> None:
        self.request(
            "PATCH",
            f"/{urllib.parse.quote(automation_id, safe='')}",
            {"state": "ACTIVE" if active else "INACTIVE"},
        )

    def dispatch(self, automation_id: str) -> dict[str, Any]:
        path = f"/{urllib.parse.quote(automation_id, safe='')}/dispatch"
        last: ControllerError | None = None
        for attempt in range(1, MAX_DISPATCH_ATTEMPTS + 1):
            try:
                result = self.request("POST", path, {})
                LOG.info("Dispatched the next automation run.")
                return result if isinstance(result, dict) else {}
            except ControllerError as exc:
                last = exc
                LOG.error(
                    "Dispatch attempt %s/%s failed: %s",
                    attempt,
                    MAX_DISPATCH_ATTEMPTS,
                    exc,
                )
                if attempt < MAX_DISPATCH_ATTEMPTS:
                    time.sleep(DISPATCH_RETRY_DELAY_SECONDS)
        raise ControllerError(
            f"Unable to dispatch the next run: {last}" if last else "Unable to dispatch the next run"
        )


def parse_runs(payload: Any) -> list[dict[str, Any]]:
    """Accept both documented shapes: the run-list object and a bare array."""
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]
    if isinstance(payload, dict):
        runs = payload.get("runs")
        if isinstance(runs, list):
            return [item for item in runs if isinstance(item, dict)]
    return []


def run_status(record: Mapping[str, Any]) -> str:
    return str(record.get("status") or "").upper()


def run_identifier(record: Mapping[str, Any]) -> str:
    return str(record.get("id") or record.get("run_id") or "")


def another_run_is_active(runs: Sequence[Mapping[str, Any]], current_run_id: str) -> bool:
    """True when a different run of this automation is queued or executing.

    This is a best-effort guard against duplicate work, not a distributed lock:
    two runs that list history at the same instant can both see nothing else.
    """
    for record in runs:
        if run_identifier(record) == current_run_id:
            continue
        if run_status(record) in ACTIVE_RUN_STATUSES:
            return True
    return False


# --------------------------------------------------------------------------- #
# Completion callback
# --------------------------------------------------------------------------- #


@dataclass
class CallbackLedger:
    """Owns the run's single terminal callback.

    The automation service answers 409 for a second callback on a terminal run,
    so this class refuses to send one and treats an "already terminal" answer
    from the service as success rather than a failure.
    """

    url: str
    key: str
    run_id: str
    transport: Transport = default_transport
    secrets: Sequence[str] = ()
    sent_status: str | None = None
    send_count: int = 0

    def send(
        self,
        status: str,
        *,
        error: str | None = None,
        conversation_id: str | None = None,
        cost: float | None = None,
    ) -> bool:
        if self.sent_status is not None:
            LOG.warning(
                "Completion callback already sent (%s); refusing to send %s again.",
                self.sent_status,
                status,
            )
            return False

        payload: dict[str, Any] = {"status": status, "run_id": self.run_id}
        if conversation_id:
            payload["conversation_id"] = conversation_id
        if cost is not None:
            payload["cost"] = cost
        if error:
            payload["error"] = redact(error, self.secrets)[:2000]

        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self.key:
            headers["Authorization"] = f"Bearer {self.key}"
        request = urllib.request.Request(
            self.url,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST",
        )

        self.sent_status = status
        self.send_count += 1
        try:
            code, raw = self.transport(request, HTTP_TIMEOUT_SECONDS)
        except Exception as exc:
            LOG.error("Completion callback failed: %s", type(exc).__name__)
            return False

        if 200 <= code < 300:
            LOG.info("Completion callback sent: %s", status)
            return True
        if code == 409:
            LOG.warning(
                "Completion callback refused (run already terminal); "
                "the recorded result stands: %s",
                redact(str(_decode(raw)), self.secrets)[:200],
            )
            return False
        LOG.error("Completion callback returned %s", code)
        return False


# --------------------------------------------------------------------------- #
# Result report
# --------------------------------------------------------------------------- #


def validate_report(data: Any) -> dict[str, Any]:
    """Validate the report contract the agent must satisfy before ending a run."""
    if not isinstance(data, dict):
        raise ReportError("Result report must be a JSON object")

    for key in ("outcome", "summary", "evidence", "pull_requests"):
        if key not in data:
            raise ReportError(f"Result report is missing {key}")

    outcome = data["outcome"]
    if outcome not in ACCEPTED_OUTCOMES:
        raise ReportError(f"Invalid result outcome: {outcome!r}")

    summary = data["summary"]
    if not isinstance(summary, str) or not summary.strip():
        raise ReportError("Result report summary must be a non-empty string")

    evidence = data["evidence"]
    if not isinstance(evidence, list):
        raise ReportError("Result report evidence must be a list")
    if not evidence:
        raise ReportError("Result report evidence is empty")
    if not all(isinstance(item, str) and item.strip() for item in evidence):
        raise ReportError("Result report evidence entries must be non-empty strings")

    pull_requests = data["pull_requests"]
    if not isinstance(pull_requests, list):
        raise ReportError("Result report pull_requests must be a list")
    if not all(isinstance(item, str) and item.strip() for item in pull_requests):
        raise ReportError("Result report pull_requests entries must be non-empty strings")

    blockers = data.get("blockers", [])
    if not isinstance(blockers, list):
        raise ReportError("Result report blockers must be a list")

    next_task = data.get("next_task", "")
    if next_task is None:
        next_task = ""
    if not isinstance(next_task, str):
        raise ReportError("Result report next_task must be a string")

    if outcome == "progress" and not next_task.strip():
        raise ReportError("A progress report must name the next task")
    if outcome == "blocked" and not [b for b in blockers if str(b).strip()]:
        raise ReportError("A blocked report must explain the blocker in blockers")

    return {
        "outcome": outcome,
        "summary": summary.strip(),
        "next_task": next_task.strip(),
        "evidence": [item.strip() for item in evidence],
        "pull_requests": [item.strip() for item in pull_requests],
        "blockers": [str(item).strip() for item in blockers if str(item).strip()],
    }


def repository_slug(repository: str) -> str:
    """Return ``owner/repo`` from the repository URL forms used in config."""
    value = repository.strip().removesuffix(".git")
    if value.startswith("git@"):
        _, _, path = value.partition(":")
        return path.strip("/")
    parsed = urllib.parse.urlparse(value)
    if parsed.scheme:
        return parsed.path.strip("/")
    return value.strip("/")


def pull_request_belongs_to_repository(url: str, repository: str) -> bool:
    """Reject PR URLs that point at a different project (or are not PRs)."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https") or parsed.netloc.lower() != "github.com":
        return False
    path = parsed.path.strip("/").split("/")
    if len(path) < 4 or path[0:2] != repository_slug(repository).split("/"):
        return False
    return path[2] in ("pull", "pulls") and path[3].isdigit()


def load_report(repository_path: Path, relative_path: str = REPORT_RELATIVE_PATH) -> dict[str, Any]:
    report_path = repository_path / relative_path
    if not report_path.is_file():
        raise ReportError(
            f"The agent did not create {relative_path} in the repository working copy"
        )
    try:
        data = json.loads(report_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ReportError(f"The result report is not valid JSON: {type(exc).__name__}") from exc
    return validate_report(data)


# --------------------------------------------------------------------------- #
# Git evidence
# --------------------------------------------------------------------------- #


def git(repository_path: Path, *arguments: str, timeout: int = 120) -> str:
    result = subprocess.run(
        ["git", "-C", str(repository_path), *arguments],
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if result.returncode != 0:
        message = redact((result.stderr or result.stdout).strip())[:300]
        raise ControllerError(
            f"git {' '.join(arguments)} failed in {repository_path.name}: {message}"
        )
    return result.stdout.strip()


def commit_set(repository_path: Path, *arguments: str) -> frozenset[str]:
    output = git(repository_path, "rev-list", *arguments)
    return frozenset(line for line in output.splitlines() if line.strip())


def remote_commit_set(repository_path: Path) -> frozenset[str]:
    """Commits reachable from a remote-tracking ref, i.e. actually pushed."""
    try:
        return commit_set(repository_path, "--remotes")
    except ControllerError as exc:
        LOG.warning("Cannot list remote-tracking commits: %s", exc)
        return frozenset()


def report_is_tracked(repository_path: Path, relative_path: str = REPORT_RELATIVE_PATH) -> bool:
    result = subprocess.run(
        ["git", "-C", str(repository_path), "ls-files", "--error-unmatch", relative_path],
        capture_output=True,
        text=True,
    )
    return result.returncode == 0


@dataclass(frozen=True)
class Progress:
    new_commits: frozenset[str] = frozenset()
    pushed_commits: frozenset[str] = frozenset()
    report_committed: bool = False

    @property
    def has_pushed_commit(self) -> bool:
        return bool(self.new_commits & self.pushed_commits)


@dataclass(frozen=True)
class Decision:
    action: str  # "continue" | "stop"
    reason: str


def verify_progress(
    repository_path: Path,
    commits_before: frozenset[str],
    report: Mapping[str, Any],
    repository: str,
) -> Progress:
    """Collect the evidence a progress claim needs, without trusting the agent."""
    commits_after = commit_set(repository_path, "--all")
    progress = Progress(
        new_commits=commits_after - commits_before,
        pushed_commits=remote_commit_set(repository_path),
        report_committed=report_is_tracked(repository_path),
    )
    LOG.info(
        "Verification: %s new commit(s), %s reachable from a remote ref",
        len(progress.new_commits),
        len(progress.new_commits & progress.pushed_commits),
    )
    if report["outcome"] != "progress":
        return progress

    if not progress.new_commits:
        raise ProgressError("The agent reported progress but created no commits")
    if not progress.has_pushed_commit:
        raise ProgressError(
            "The agent reported progress but no new commit is reachable from a remote ref; "
            "the branch was not pushed"
        )
    if progress.report_committed:
        raise ProgressError(f"{REPORT_RELATIVE_PATH} was committed; the report must stay untracked")
    if not report["pull_requests"]:
        raise ProgressError("The agent reported progress but supplied no pull request")
    foreign = [
        url
        for url in report["pull_requests"]
        if not pull_request_belongs_to_repository(url, repository)
    ]
    if foreign:
        raise ProgressError(
            "The agent reported a pull request that does not belong to this repository: "
            + ", ".join(foreign[:3])
        )
    return progress


def decide(report: Mapping[str, Any], progress: Progress) -> Decision:
    outcome = report["outcome"]
    if outcome == "complete":
        return Decision("stop", "complete")
    if outcome == "blocked":
        return Decision("stop", "blocked")
    if outcome != "progress":
        raise ControllerError(f"Unexpected outcome: {outcome!r}")
    if not report["next_task"].strip():
        raise ProgressError("A progress report must name the next task")
    if not progress.has_pushed_commit:
        raise ProgressError("Progress requires a pushed commit")
    return Decision("continue", report["next_task"])


# --------------------------------------------------------------------------- #
# Agent session
# --------------------------------------------------------------------------- #


@dataclass
class SessionResult:
    report: dict[str, Any]
    commits_before: frozenset[str] = frozenset()
    progress: Progress = field(default_factory=Progress)
    conversation_id: str | None = None
    cost: float | None = None
    repository_path: Path | None = None


def plugin_root() -> Path:
    return Path(__file__).resolve().parent.parent


def sdk_available() -> bool:
    """True when the current interpreter can import the OpenHands SDK.

    ``find_spec`` on a dotted name imports the parent package and raises
    ``ModuleNotFoundError`` when it is absent, so a missing SDK has to be
    answered here rather than propagated: "not installed yet" is the normal
    state that triggers the re-exec into the run-local virtual environment.
    """
    try:
        return importlib.util.find_spec("openhands.sdk") is not None
    except (ImportError, ValueError, AttributeError):
        return False


def ensure_sdk_runtime() -> None:
    """Re-exec inside the run-local virtual environment when the SDK is absent.

    The manifest command is ``python3 scripts/main.py`` (system interpreter), so
    this makes the setup script's ``.venv`` authoritative without changing the
    documented entrypoint.
    """
    if sdk_available():
        return
    venv_python = plugin_root() / ".venv" / "bin" / "python"
    if venv_python.is_file() and os.environ.get("SSP_CONTROLLER_REEXEC") != "1":
        os.environ["SSP_CONTROLLER_REEXEC"] = "1"
        try:
            os.execv(
                str(venv_python),
                [str(venv_python), str(Path(__file__).resolve()), *sys.argv[1:]],
            )
        except OSError as exc:
            raise ControllerError(
                "Cannot start the run-local interpreter at .venv: "
                f"{exc.strerror or type(exc).__name__}"
            ) from exc
    raise ControllerError(
        "The OpenHands SDK is not importable. Run setup.sh to build .venv first."
    )


def build_agent_prompt(settings: Settings, repository_path: Path, report_path: Path) -> str:
    repository = settings.repository
    return f"""
You are the autonomous development agent for Sheet Set Pro (Mitchell's Metal
Roofing, Bendigo VIC). You are working on ONE coherent development task in this
run.

REPOSITORY: {repository}
BRANCH CLONED BY THE CONTROLLER: {settings.branch}
YOUR WORKING COPY: {repository_path}
RESULT REPORT TO WRITE (untracked, never commit it): {report_path}

The working copy is already cloned and authenticated for this run. Work in it.
There are already several open, unmerged pull requests in a stack (supplier
output, offline-first, aerial capture, roof outline, catalogue verification,
roof calculation). Read them before choosing work: extend the right branch or
open a new small branch off {settings.branch} instead of duplicating or
conflicting with unmerged work.

FIRST: INVESTIGATE, THEN IMPLEMENT.
1. Read the approved architecture and delivery notes in the repository.
2. Inspect what genuinely works: application code, tests, CI status; not screens.
3. Inspect open, merged and draft pull requests, branches and recent commits.
4. Identify unfinished work, known defects and the highest-value next task.
5. Implement that task. Prefer working functionality over placeholders.

NON-NEGOTIABLE PROJECT RULES
- Preserve the approved architecture and business rules.
- AI proposes; spatial systems measure; deterministic engines calculate;
  the operator validates. AI may never approve manufacturing-critical
  measurements on its own.
- Preserve provenance, evidence, uncertainty, revisions, validation and
  approval history. Never overwrite issued documents or historical results.
- Integer millimetres and integer cents for critical calculations.
- Never use Web Mercator as an authoritative measurement CRS.
- Preserve offline-first behaviour and safe synchronisation.
- Never invent manufacturer specifications, product rules, supplier details or
  accuracy claims. Missing rules produce unverified output, not guesses.
- Never bypass RELEASED and validation gates.
- Out of scope: Xero, MYOB or any accounting integration; general ledger;
  supplier integrations, portal, management or onboarding; customer portal;
  payroll; employee management; inventory; scheduling; CRM; multi-tenancy.
  Existing supplier order export is frozen.
- No unapproved paid services, public deployments, hosted migrations or
  manufacturing releases. Do not change repository visibility or permissions.
- Do not merge pull requests. Do not create or modify OpenHands automations.

QUALITY BAR
- Choose one task that can be finished and verified in this run.
- Reuse existing patterns; make targeted changes, not rewrites.
- Add or update tests for behaviour you change.
- Run the relevant checks and report the actual results: unit tests, typecheck,
  production build and the database suite where they apply.
- Do not weaken validation, delete tests, or disable CI to make things pass.
- Do not leave uncommitted or half-finished work.
- Never commit credentials, tokens, generated build output or the result report.

GIT AND PULL REQUESTS
- Do not commit to main. Use a working branch named openhands/<short-topic>.
- Commit meaningful changes with clear messages, push the branch, then create a
  pull request or update the relevant existing one. Do not merge it.
- The push must succeed: the controller verifies the new commit is reachable
  from a remote ref. If GitHub credentials are unavailable, report blocked.
- Include what changed, what you tested and what remains limited.

STOP AND REPORT blocked WHEN
- Credentials or permissions needed for the chosen task are unavailable.
- A decision needs the owner's approval (architecture, business rule, paid
  service, hosted migration, public deployment, manufacturing release).
- Safe progress is impossible, or you cannot verify your own result.

REPORT complete ONLY when the whole approved scope is implemented and verified.
Finishing one feature is progress, not completion.

REQUIRED RESULT REPORT
Before you finish, write this file (valid JSON, this exact shape):

{{
  "outcome": "progress",
  "summary": "What was actually completed.",
  "next_task": "The next specific task, or an empty string if not applicable.",
  "evidence": [
    "Commands actually run and their results.",
    "Commit hashes and verifiable implementation evidence."
  ],
  "pull_requests": ["https://github.com/maddy0508/sheet-set-pro/pull/N"],
  "blockers": []
}}

outcome is one of progress, blocked, complete. For progress: real commits, a
pushed branch, a pull request URL for {repository}, and a next_task. For
blocked: explain the blocker in blockers. For complete: cite the evidence.
Do not commit the report. Do not claim progress without evidence.
"""


def _open_workspace(settings: Settings, env: Mapping[str, str]) -> Any:
    from openhands.workspace import OpenHandsCloudWorkspace

    cloud_api_url = first_non_empty(
        env.get("OPENHANDS_CLOUD_API_URL"),
        env.get("OPENHANDS_HOST"),
        DEFAULT_HOST,
    )
    return OpenHandsCloudWorkspace(
        local_agent_server_mode=True,
        cloud_api_url=cloud_api_url,
        cloud_api_key=settings.api_key,
        keep_alive=True,
    )


def run_development_session(
    settings: Settings, env: Mapping[str, str] | None = None
) -> SessionResult:
    """Start one AI development conversation and collect its verified evidence."""
    env = os.environ if env is None else env

    ensure_sdk_runtime()

    # Imported lazily so the controller's pure logic is testable without the SDK.
    from openhands.sdk import Conversation
    from openhands.sdk.automation import automation_conversation_kwargs
    from openhands.tools.preset.default import get_default_agent

    workspace_ctx = _open_workspace(settings, env)

    # The SDK posts its own callback on workspace exit, before verification.
    # Hiding the URL from os.environ (which is what the SDK reads) makes the
    # controller the single owner of that callback.
    with hidden_env(("AUTOMATION_CALLBACK_URL",)):
        with workspace_ctx as workspace:
            clone = workspace.clone_repos([{"url": settings.repository, "ref": settings.branch}])
            failed = list(getattr(clone, "failed_repos", []) or [])
            if failed:
                raise ControllerError(f"Cloning failed for: {', '.join(map(str, failed))}")
            mappings = getattr(clone, "repo_mappings", {}) or {}
            if not mappings:
                raise ControllerError("Repository clone returned no mappings")
            mapping = next(iter(mappings.values()))
            repository_path = Path(mapping.local_path).resolve()
            if not repository_path.is_dir():
                raise ControllerError("The cloned repository path does not exist")

            git(repository_path, "fetch", "--all", "--prune", "--quiet", timeout=180)
            commits_before = commit_set(repository_path, "--all")

            profile_name = first_non_empty(env.get("AUTOMATION_LLM_PROFILE_NAME")) or None
            llm = workspace.get_llm(profile_name=profile_name)
            agent = get_default_agent(llm=llm, cli_mode=True)
            conversation = Conversation(
                agent=agent,
                workspace=workspace,
                **automation_conversation_kwargs(),
            )

            conversation_id: str | None = None
            cost: float | None = None
            try:
                conversation.send_message(
                    build_agent_prompt(
                        settings,
                        repository_path,
                        repository_path / REPORT_RELATIVE_PATH,
                    )
                )
                conversation.run()
                conversation.refresh_from_server()
                status = conversation.execution_status
                status_name = str(getattr(status, "value", status)).upper()
                conversation_id = str(conversation.id)
                cost = _conversation_cost(conversation)
                if status_name != "FINISHED":
                    raise ControllerError(
                        f"The agent conversation did not finish cleanly (status: {status_name})"
                    )
            finally:
                try:
                    conversation.close()
                except Exception as exc:  # closing must not mask the real error
                    LOG.warning("conversation.close() failed: %s", type(exc).__name__)

            # Re-fetch so a commit pushed moments before the agent finished is
            # visible as a remote-tracking ref, then verify the claim.
            try:
                git(repository_path, "fetch", "--all", "--prune", "--quiet", timeout=180)
            except ControllerError as exc:
                LOG.warning("Post-run fetch failed: %s", exc)

            report = load_report(repository_path)
            progress = verify_progress(
                repository_path, commits_before, report, settings.repository
            )

    return SessionResult(
        report=report,
        commits_before=commits_before,
        progress=progress,
        conversation_id=conversation_id,
        cost=cost,
        repository_path=repository_path,
    )


def _conversation_cost(conversation: Any) -> float | None:
    try:
        metrics = conversation.conversation_stats.get_combined_metrics()
        value = metrics.accumulated_cost
        return float(value) if value is not None else None
    except Exception:
        return None


# --------------------------------------------------------------------------- #
# Orchestration
# --------------------------------------------------------------------------- #


def _disable_quietly(client: ApiClient, automation_id: str) -> None:
    try:
        client.set_active(automation_id, active=False)
        LOG.warning("Automation %s disabled; re-enable it after review.", automation_id)
    except ControllerError as exc:
        LOG.error("Could not disable the automation: %s", exc)


def main(
    *,
    environ: Mapping[str, str] | None = None,
    transport: Transport | None = None,
    session_runner: SessionRunner | None = None,
) -> int:
    env = dict(os.environ if environ is None else environ)
    configure_logging(env)

    try:
        settings = Settings.from_env(env)
    except ControllerError as exc:
        LOG.error("Controller cannot start: %s", exc)
        return 2

    transport = transport or default_transport
    secrets = known_secrets(env)
    client = ApiClient(
        api_base=settings.api_base,
        api_key=settings.api_key,
        transport=transport,
        secrets=secrets,
    )
    ledger = CallbackLedger(
        url=settings.callback_url,
        key=settings.callback_key,
        run_id=settings.run_id,
        transport=transport,
        secrets=secrets,
    )

    LOG.info(
        "Run %s of automation %s (repository %s, branch %s)",
        settings.run_id,
        settings.automation_id,
        settings.repository,
        settings.branch,
    )

    try:
        runs = client.list_runs(settings.automation_id)
        if another_run_is_active(runs, settings.run_id):
            LOG.warning("Another run of this automation is pending or running; skipping.")
            ledger.send(TERMINAL_SUCCESS, error=None)
            return 0

        runner = session_runner or run_development_session
        result = runner(settings, env)
        decision = decide(result.report, result.progress)
        LOG.info("Agent outcome: %s (%s)", result.report["outcome"], decision.reason)

        if decision.action == "stop":
            _disable_quietly(client, settings.automation_id)
            ledger.send(
                TERMINAL_SUCCESS,
                conversation_id=result.conversation_id,
                cost=result.cost,
            )
            LOG.warning("Automation stopped intentionally: %s", decision.reason)
            return 0

        # Dispatch before reporting completion: a dispatched successor is the
        # only thing that keeps the chain alive if the callback then fails.
        client.dispatch(settings.automation_id)
        ledger.send(
            TERMINAL_SUCCESS,
            conversation_id=result.conversation_id,
            cost=result.cost,
        )
        LOG.info("Continuation scheduled. Next task: %s", result.report["next_task"])
        return 0

    except Exception as exc:  # noqa: BLE001 - the run must always end in a callback
        message = redact(f"{type(exc).__name__}: {exc}", secrets)
        LOG.error(
            "Automation controller failed: %s\n%s",
            message,
            redact(traceback.format_exc(), secrets),
        )
        _disable_quietly(client, settings.automation_id)
        ledger.send(TERMINAL_FAILURE, error=message)
        return 1


if __name__ == "__main__":
    sys.exit(main())
