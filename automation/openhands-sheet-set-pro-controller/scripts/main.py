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

import base64
import calendar
import importlib.util
import json
import logging
import os
import re
import shlex
import sys
import time
import traceback
import uuid
import urllib.error
import urllib.parse
import urllib.request
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterator, Mapping, Sequence

LOG = logging.getLogger("sheet-set-pro.controller")

AUTOMATION_API_VERSION = "v1"
DEFAULT_HOST = "https://app.all-hands.dev"
DEFAULT_REPOSITORY = "https://github.com/maddy0508/sheet-set-pro"
DEFAULT_BRANCH = "main"
DEFAULT_STATE_BRANCH = "automation/state"
DEFAULT_DEVELOPMENT_BRANCH = "openhands/autonomous-dev"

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
    state_branch: str = DEFAULT_STATE_BRANCH
    development_branch: str = DEFAULT_DEVELOPMENT_BRANCH
    lease_seconds: float = 2700.0
    conversation_budget_seconds: float = 1500.0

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

        def number(name: str, default: float) -> float:
            raw = (env.get(name) or "").strip()
            if not raw:
                return default
            try:
                return float(raw)
            except ValueError:
                raise ControllerError(f"{name} must be a number") from None

        return cls(
            api_base=resolve_api_base(env),
            api_key=api_key,
            automation_id=automation_id,
            run_id=require(env, "AUTOMATION_RUN_ID"),
            repository=repository,
            branch=branch,
            callback_url=callback_url,
            callback_key=callback_key,
            state_branch=first_non_empty(
                env.get("SHEET_SET_PRO_STATE_BRANCH"), DEFAULT_STATE_BRANCH
            ),
            development_branch=first_non_empty(
                env.get("SHEET_SET_PRO_DEVELOPMENT_BRANCH"), DEFAULT_DEVELOPMENT_BRANCH
            ),
            lease_seconds=number("SHEET_SET_PRO_LEASE_SECONDS", 2700.0),
            conversation_budget_seconds=number(
                "SHEET_SET_PRO_CONVERSATION_BUDGET_SECONDS", 1500.0
            ),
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
# The agent's end-of-run report
# --------------------------------------------------------------------------- #

TRAILER_FIELDS = ("OUTCOME", "NEXT_TASK", "SUMMARY", "PR")
_TRAILER_LINE = re.compile(
    r"(?m)^[ \t]*(OUTCOME|NEXT_TASK|SUMMARY|PR)[ \t]*:[ \t]*(.*?)[ \t]*$"
)


@dataclass(frozen=True)
class AgentReport:
    outcome: str
    next_task: str
    summary: str
    pr_url: str


def parse_agent_report(text: str) -> AgentReport:
    """Read the machine-readable trailer the prompt asks the agent to end with."""
    if not isinstance(text, str) or not text.strip():
        raise ReportError("The agent produced no final message to verify")

    found: dict[str, str] = {}
    for match in _TRAILER_LINE.finditer(text):
        found[match.group(1).upper()] = match.group(2).strip()

    outcome = found.get("OUTCOME", "").strip().lower()
    if outcome not in ACCEPTED_OUTCOMES:
        raise ReportError(
            "The final message has no valid OUTCOME line (expected one of "
            f"{', '.join(sorted(ACCEPTED_OUTCOMES))})"
        )
    next_task = found.get("NEXT_TASK", "").strip()
    if outcome == "progress" and not next_task:
        raise ReportError("An OUTCOME of progress must name the NEXT_TASK")
    pr_url = found.get("PR", "").strip()
    if pr_url.lower() in {"none", "-", "n/a", "no"}:
        pr_url = ""
    return AgentReport(
        outcome=outcome,
        next_task=next_task,
        summary=found.get("SUMMARY", "").strip(),
        pr_url=pr_url,
    )


def final_agent_text(events: Sequence[Any]) -> str:
    """Text of the agent's most recent message.

    Only ``MessageEvent``s from the agent count. Tool output and the user prompt
    also carry text, and a trailer copied from the prompt must never be read
    back as if the agent had produced it.
    """
    for event in reversed(list(events)):
        if str(getattr(event, "source", "")) != "agent":
            continue
        message = getattr(event, "llm_message", None)
        content = getattr(message, "content", None) or []
        parts = [str(getattr(part, "text", "") or "") for part in content]
        text = "\n".join(part for part in parts if part).strip()
        if text:
            return text
    raise ReportError("The conversation has no agent message to verify")


# --------------------------------------------------------------------------- #
# Durable controller state
# --------------------------------------------------------------------------- #

STATE_FILE = "controller-state.json"
STATE_REPO_DIR = "/tmp/ssp-state-repo"
DEV_REPO_DIR = "/workspace/project/sheet-set-pro"

SEED_TASK = (
    "Read the repository documentation and current implementation, then complete the "
    "highest-priority unfinished piece of the measurement -> validation -> layout "
    "workflow. Keep the change small, tested and consistent with SSP-01 v1.2, and name "
    "the next task in your report."
)


def _iso_in(seconds: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + seconds))


def _optional_str(value: Any) -> str | None:
    text = str(value).strip() if value is not None else ""
    return text or None


@dataclass
class ControllerState:
    """Everything that must survive between runs.

    Stored on its own orphan branch in the repository so it outlives both this
    run's sandbox and the persistent development sandbox.
    """

    sandbox_id: str | None = None
    conversation_id: str | None = None
    repo_path: str = ""
    branch: str = DEFAULT_DEVELOPMENT_BRANCH
    next_task: str = SEED_TASK
    last_run_id: str = ""
    last_outcome: str = ""
    consecutive_failures: int = 0
    lease_run_id: str = ""
    lease_expires_at: str = ""
    runs: list[dict[str, Any]] = field(default_factory=list)
    schema: int = 1

    @classmethod
    def from_json(cls, data: Any) -> "ControllerState":
        if not isinstance(data, dict):
            raise ControllerError("The stored controller state is not a JSON object")
        state = cls()
        state.sandbox_id = _optional_str(data.get("sandbox_id"))
        state.conversation_id = _optional_str(data.get("conversation_id"))
        state.repo_path = str(data.get("repo_path") or "")
        state.branch = str(data.get("branch") or DEFAULT_DEVELOPMENT_BRANCH)
        state.next_task = str(data.get("next_task") or SEED_TASK)
        state.last_run_id = str(data.get("last_run_id") or "")
        state.last_outcome = str(data.get("last_outcome") or "")
        try:
            state.consecutive_failures = int(data.get("consecutive_failures") or 0)
        except (TypeError, ValueError):
            state.consecutive_failures = 0
        state.lease_run_id = str(data.get("lease_run_id") or "")
        state.lease_expires_at = str(data.get("lease_expires_at") or "")
        runs = data.get("runs")
        state.runs = (
            [item for item in runs if isinstance(item, dict)][-20:]
            if isinstance(runs, list)
            else []
        )
        return state

    def to_json(self) -> dict[str, Any]:
        return {
            "schema": self.schema,
            "sandbox_id": self.sandbox_id,
            "conversation_id": self.conversation_id,
            "repo_path": self.repo_path,
            "branch": self.branch,
            "next_task": self.next_task,
            "last_run_id": self.last_run_id,
            "last_outcome": self.last_outcome,
            "consecutive_failures": self.consecutive_failures,
            "lease_run_id": self.lease_run_id,
            "lease_expires_at": self.lease_expires_at,
            "runs": self.runs,
            "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }

    def lease_is_live(self, now: float | None = None) -> bool:
        """True while a lease is unexpired, so a second run must stand down."""
        if not self.lease_run_id or not self.lease_expires_at:
            return False
        now = time.time() if now is None else now
        try:
            expires = calendar.timegm(
                time.strptime(self.lease_expires_at, "%Y-%m-%dT%H:%M:%SZ")
            )
        except ValueError:
            return False
        return expires > now

    def take_lease(self, run_id: str, seconds: float) -> None:
        self.lease_run_id = run_id
        self.lease_expires_at = _iso_in(seconds)

    def release_lease(self) -> None:
        self.lease_run_id = ""
        self.lease_expires_at = ""

    def record(self, entry: Mapping[str, Any]) -> None:
        self.runs.append(dict(entry))
        self.runs = self.runs[-20:]


# --------------------------------------------------------------------------- #
# SDK runtime
# --------------------------------------------------------------------------- #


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


# --------------------------------------------------------------------------- #
# Sandbox access
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class CommandResult:
    exit_code: int
    stdout: str
    stderr: str


class Sandbox:
    """Command execution inside one SDK workspace."""

    def __init__(self, workspace: Any) -> None:
        self.workspace = workspace

    def run(self, command: str, timeout: int = 300) -> CommandResult:
        result = self.workspace.execute_command(command, timeout=timeout)
        return CommandResult(
            exit_code=int(getattr(result, "exit_code", 1) or 0),
            stdout=str(getattr(result, "stdout", "") or ""),
            stderr=str(getattr(result, "stderr", "") or ""),
        )

    def check(self, command: str, timeout: int = 300) -> str:
        result = self.run(command, timeout=timeout)
        if result.exit_code != 0:
            detail = (result.stderr or result.stdout).strip().splitlines()
            raise ControllerError(
                f"Sandbox command failed ({result.exit_code}): "
                f"{detail[-1] if detail else command[:120]}"
            )
        return result.stdout

    def git(self, repo: str, *arguments: str, timeout: int = 300) -> str:
        command = " ".join(
            ["git", "-C", shlex.quote(repo), *(shlex.quote(str(a)) for a in arguments)]
        )
        return self.check(command, timeout=timeout)


def github_token(workspace: Any) -> str | None:
    """The provider token the sandbox's agent server holds, if any.

    ``clone_repos`` uses the same private accessor internally; the controller
    needs the value itself because it clones inside the sandbox rather than in
    its own process.
    """
    getter = getattr(workspace, "_get_secret_value", None)
    if not callable(getter):
        return None
    try:
        token = getter("github_token")
    except Exception as exc:  # noqa: BLE001 - no token is a valid state
        LOG.warning("Could not read the git token: %s", type(exc).__name__)
        return None
    return str(token) if token else None


def authenticated_url(settings: "Settings", token: str | None) -> str:
    """A clone URL that can push. The token is never logged."""
    base = settings.repository
    if not token or not base.startswith("https://"):
        return base
    prefix = "https://"
    return f"{prefix}x-access-token:{token}@{base[len(prefix):]}"


def clone_repository(
    sandbox: Sandbox,
    settings: "Settings",
    token: str | None,
    path: str,
    *,
    branch: str | None = None,
) -> str:
    """Clone inside the sandbox. ``clone_repos`` clones in the caller's process."""
    checkout = branch or settings.branch
    script = (
        f"rm -rf {shlex.quote(path)} && "
        f"git clone --quiet --branch {shlex.quote(checkout)} "
        f"{shlex.quote(authenticated_url(settings, token))} {shlex.quote(path)}"
    )
    result = sandbox.run(script, timeout=600)
    if result.exit_code != 0:
        detail = (result.stderr or result.stdout).strip().splitlines()
        raise ControllerError(
            f"Cloning {repository_slug(settings.repository)} into {path} failed: "
            f"{redact(detail[-1], [token] if token else []) if detail else 'no output'}"
        )
    LOG.info("Cloned %s into %s.", repository_slug(settings.repository), path)
    return path


def prepare_state_repository(
    sandbox: Sandbox, settings: "Settings", token: str | None
) -> str:
    """A clone used only to read and publish the durable state branch."""
    return clone_repository(sandbox, settings, token, STATE_REPO_DIR)


def read_state(sandbox: Sandbox, repository_path: str, settings: "Settings") -> ControllerState:
    """Load the durable state from its branch; fresh state when it is absent."""
    fetched = sandbox.run(
        f"cd {shlex.quote(repository_path)} && "
        f"git fetch --quiet --force origin {shlex.quote(settings.state_branch)} && "
        f"git show FETCH_HEAD:{STATE_FILE}",
        timeout=180,
    )
    if fetched.exit_code != 0:
        LOG.info(
            "No %s branch yet; starting with fresh controller state.",
            settings.state_branch,
        )
        return ControllerState()

    try:
        data = json.loads(fetched.stdout)
    except json.JSONDecodeError as exc:
        raise ControllerError(
            f"The stored controller state is not valid JSON: {exc}"
        ) from None
    return ControllerState.from_json(data)


def publish_state(
    sandbox: Sandbox, repository_path: str, settings: "Settings", state: ControllerState
) -> None:
    """Commit the state to its own branch, without touching the working tree."""
    payload = base64.b64encode(
        json.dumps(state.to_json(), indent=2, sort_keys=True).encode("utf-8")
    ).decode("ascii")
    message = f"controller state: run {state.last_run_id} {state.last_outcome}"
    script = f"""set -e
cd {shlex.quote(repository_path)}
git fetch --quiet --force origin {shlex.quote(settings.state_branch)} || true
BASE=$(git rev-parse --verify -q FETCH_HEAD || true)
printf '%s' '{payload}' | base64 -d > /tmp/ssp-state.json
BLOB=$(git hash-object -w /tmp/ssp-state.json)
INDEX=/tmp/ssp-state-index
rm -f "$INDEX"
if [ -n "$BASE" ]; then GIT_INDEX_FILE="$INDEX" git read-tree "$BASE"; else GIT_INDEX_FILE="$INDEX" git read-tree --empty; fi
GIT_INDEX_FILE="$INDEX" git update-index --add --cacheinfo 100644,"$BLOB",{STATE_FILE}
TREE=$(GIT_INDEX_FILE="$INDEX" git write-tree)
IDENTITY="-c user.name=openhands -c user.email=openhands@all-hands.dev"
if [ -n "$BASE" ]; then
  COMMIT=$(git $IDENTITY commit-tree "$TREE" -p "$BASE" -m {shlex.quote(message)})
else
  COMMIT=$(git $IDENTITY commit-tree "$TREE" -m {shlex.quote(message)})
fi
git push --quiet origin "$COMMIT:refs/heads/{settings.state_branch}"
rm -f "$INDEX" /tmp/ssp-state.json
"""
    sandbox.check(script, timeout=300)
    LOG.info("Controller state published to %s.", settings.state_branch)


# --------------------------------------------------------------------------- #
# Workspaces: one per run, plus the persistent development workspace
# --------------------------------------------------------------------------- #


def _cloud_api_url(env: Mapping[str, str]) -> str:
    return first_non_empty(
        env.get("OPENHANDS_CLOUD_API_URL"),
        env.get("OPENHANDS_HOST"),
        DEFAULT_HOST,
    )


def open_run_workspace(settings: "Settings", env: Mapping[str, str]) -> Any:
    """The sandbox this run's script executes in (torn down when the run ends)."""
    from openhands.workspace import OpenHandsCloudWorkspace

    return OpenHandsCloudWorkspace(
        local_agent_server_mode=True,
        cloud_api_url=_cloud_api_url(env),
        cloud_api_key=settings.api_key,
        keep_alive=True,
    )


def open_development_workspace(
    settings: "Settings", env: Mapping[str, str], state: ControllerState
) -> Any:
    """The persistent sandbox the development conversation lives in.

    Created on the first run, resumed by id afterwards. ``keep_alive`` stops the
    SDK deleting it when the context exits.
    """
    from openhands.workspace import OpenHandsCloudWorkspace

    kwargs: dict[str, Any] = {
        "cloud_api_url": _cloud_api_url(env),
        "cloud_api_key": settings.api_key,
        "keep_alive": True,
    }
    if state.sandbox_id:
        kwargs["sandbox_id"] = state.sandbox_id
    try:
        return OpenHandsCloudWorkspace(**kwargs)
    except Exception as exc:  # noqa: BLE001 - the sandbox may be gone
        if state.sandbox_id:
            raise ControllerError(
                "The persistent development sandbox "
                f"{state.sandbox_id} could not be resumed: {type(exc).__name__}: {exc}"
            ) from None
        raise ControllerError(
            f"Could not create the development sandbox: {type(exc).__name__}: {exc}"
        ) from None


def workspace_sandbox_id(workspace: Any) -> str | None:
    """The sandbox id a workspace is actually attached to, new or resumed."""
    for attribute in ("sandbox_id", "_sandbox_id"):
        value = getattr(workspace, attribute, None)
        if value:
            return str(value)
    return None


def ensure_repository(
    sandbox: Sandbox,
    settings: "Settings",
    state: ControllerState,
    token: str | None,
) -> str:
    """Return the repository path, cloning once when it is not there yet."""
    path = state.repo_path or DEV_REPO_DIR
    if sandbox.run(f"test -d {shlex.quote(path)}/.git", timeout=60).exit_code == 0:
        LOG.info("Reusing the existing working copy at %s.", path)
    else:
        clone_repository(sandbox, settings, token, path)

    branch = state.branch or DEFAULT_DEVELOPMENT_BRANCH
    sandbox.run(
        f"cd {shlex.quote(path)} && "
        f"git checkout -q -B {shlex.quote(branch)} --track "
        f"origin/{shlex.quote(branch)} 2>/dev/null || "
        f"git checkout -q -B {shlex.quote(branch)}",
        timeout=120,
    )
    sandbox.run(
        f"git -C {shlex.quote(path)} config user.name openhands && "
        f"git -C {shlex.quote(path)} config user.email openhands@all-hands.dev",
        timeout=60,
    )
    return path


def repository_slug(repository: str) -> str:
    text = repository.strip().rstrip("/")
    if text.endswith(".git"):
        text = text[: -len(".git")]
    if "://" in text:
        text = text.split("://", 1)[1]
    if text.startswith("git@"):
        text = text[len("git@") :].replace(":", "/", 1)
    parts = [part for part in text.split("/") if part]
    return "/".join(parts[-2:]).lower()


def pull_request_belongs_to_repository(url: str, repository: str) -> bool:
    if not url.startswith("https://"):
        return False
    slug = repository_slug(repository)
    lowered = url.lower()
    return f"github.com/{slug}/pull/" in lowered or f"github.com/{slug}/pulls/" in lowered


def verify_repository(
    sandbox: Sandbox, repository_path: str, settings: "Settings"
) -> dict[str, str]:
    """Prove the sandbox holds the expected repository before the agent runs."""
    remote = sandbox.git(repository_path, "remote", "get-url", "origin").strip()
    if repository_slug(remote) != repository_slug(settings.repository):
        raise ControllerError(
            f"The working copy's origin is {repository_slug(remote)}, not "
            f"{repository_slug(settings.repository)}"
        )
    return {
        "toplevel": sandbox.git(repository_path, "rev-parse", "--show-toplevel").strip(),
        "remote": remote,
        "branch": sandbox.git(repository_path, "rev-parse", "--abbrev-ref", "HEAD").strip(),
        "dirty": sandbox.git(repository_path, "status", "--porcelain").strip(),
        "head": sandbox.git(repository_path, "rev-parse", "HEAD").strip(),
    }


# --------------------------------------------------------------------------- #
# Conversation: one identity, resumed every run
# --------------------------------------------------------------------------- #


def build_agent_prompt(
    settings: "Settings", state: ControllerState, repository_path: str
) -> str:
    return f"""You are the Sheet Set Pro development agent for Mitchell's Metal Roofing (Bendigo, VIC).

This is a continuing conversation. Earlier turns hold decisions, findings and unfinished work: read them before you start, and do not repeat work that is already done.

Repository: {settings.repository}
Working copy: {repository_path}
Work on branch: {state.branch}

The product: an offline-first roofing measurement, layout, estimating and job-management application (React, TypeScript, Vite, Capacitor, Supabase/PostGIS, MapLibre, Three.js, and Python/FastAPI for AI services). The spine is Customer -> Job -> Roof -> Measurement -> Validation -> Layout -> Materials -> Estimate -> Quote -> Invoice -> Payment.

Rules that are not negotiable:
- AI proposes, spatial systems measure, deterministic engines calculate, the operator validates. Never let AI approve a manufacturing-critical measurement.
- Preserve measurement provenance, uncertainty, revision history, operator approvals and manufacturing release gates. Integer millimetres and cents for critical arithmetic.
- Out of scope, permanently: accounting integrations (Xero/MYOB), supplier integrations or portals, customer portals, payroll, paid services, public deployment.

THIS RUN'S TASK
{state.next_task}

HOW TO WORK
1. Inspect the code and documentation for this task before changing anything.
2. Make the smallest coherent change that actually completes it. Keep the existing architecture.
3. Add or update tests. Run what applies: `npm test`, `npx tsc --noEmit`, `npm run build`, `pytest`. Fix what your change breaks.
4. Commit on `{state.branch}` with a clear message and push it to origin.
5. Open or update a pull request for the branch. Never merge it: feature pull requests need the owner's review.
6. Do not touch secrets, credentials, CI permissions, billing or deployment. No new paid services.
7. Aim to finish within 15 minutes of work and commit early, so partial progress is durable.
8. If the task cannot be completed safely, stop and report OUTCOME: blocked with the reason.

END YOUR FINAL MESSAGE WITH EXACTLY THESE FOUR LINES
OUTCOME: progress|blocked|complete
NEXT_TASK: <one sentence: the next concrete development task>
SUMMARY: <one line: what you changed and verified>
PR: <pull request URL, or none>
"""


def execution_status(conversation: Any) -> str:
    """The server's execution status, as an upper-case string."""
    state = getattr(conversation, "state", None)
    status = getattr(state, "execution_status", None)
    return str(getattr(status, "value", status) or "").upper()


def final_agent_text(events: Sequence[Any]) -> str:
    """Text of the agent's most recent message.

    Only ``MessageEvent``s from the agent count. Tool output and the user prompt
    also carry text, and a trailer copied from the prompt must never be read
    back as if the agent had produced it.
    """
    for event in reversed(list(events)):
        if str(getattr(event, "source", "")) != "agent":
            continue
        message = getattr(event, "llm_message", None)
        content = getattr(message, "content", None) or []
        parts = [str(getattr(part, "text", "") or "") for part in content]
        text = "\n".join(part for part in parts if part).strip()
        if text:
            return text
    raise ReportError("The conversation has no agent message to verify")


# --------------------------------------------------------------------------- #
# Durable controller state
# --------------------------------------------------------------------------- #

STATE_FILE = "controller-state.json"
STATE_REPO_DIR = "/tmp/ssp-state-repo"
DEV_REPO_DIR = "/workspace/project/sheet-set-pro"

SEED_TASK = (
    "Read the repository documentation and current implementation, then complete the "
    "highest-priority unfinished piece of the measurement -> validation -> layout "
    "workflow. Keep the change small, tested and consistent with SSP-01 v1.2, and name "
    "the next task in your report."
)


def _iso_in(seconds: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + seconds))


def _optional_str(value: Any) -> str | None:
    text = str(value).strip() if value is not None else ""
    return text or None


@dataclass
class ControllerState:
    """Everything that must survive between runs.

    Stored on its own orphan branch in the repository so it outlives both this
    run's sandbox and the persistent development sandbox.
    """

    sandbox_id: str | None = None
    conversation_id: str | None = None
    repo_path: str = ""
    branch: str = DEFAULT_DEVELOPMENT_BRANCH
    next_task: str = SEED_TASK
    last_run_id: str = ""
    last_outcome: str = ""
    consecutive_failures: int = 0
    lease_run_id: str = ""
    lease_expires_at: str = ""
    runs: list[dict[str, Any]] = field(default_factory=list)
    schema: int = 1

    @classmethod
    def from_json(cls, data: Any) -> "ControllerState":
        if not isinstance(data, dict):
            raise ControllerError("The stored controller state is not a JSON object")
        state = cls()
        state.sandbox_id = _optional_str(data.get("sandbox_id"))
        state.conversation_id = _optional_str(data.get("conversation_id"))
        state.repo_path = str(data.get("repo_path") or "")
        state.branch = str(data.get("branch") or DEFAULT_DEVELOPMENT_BRANCH)
        state.next_task = str(data.get("next_task") or SEED_TASK)
        state.last_run_id = str(data.get("last_run_id") or "")
        state.last_outcome = str(data.get("last_outcome") or "")
        try:
            state.consecutive_failures = int(data.get("consecutive_failures") or 0)
        except (TypeError, ValueError):
            state.consecutive_failures = 0
        state.lease_run_id = str(data.get("lease_run_id") or "")
        state.lease_expires_at = str(data.get("lease_expires_at") or "")
        runs = data.get("runs")
        state.runs = (
            [item for item in runs if isinstance(item, dict)][-20:]
            if isinstance(runs, list)
            else []
        )
        return state

    def to_json(self) -> dict[str, Any]:
        return {
            "schema": self.schema,
            "sandbox_id": self.sandbox_id,
            "conversation_id": self.conversation_id,
            "repo_path": self.repo_path,
            "branch": self.branch,
            "next_task": self.next_task,
            "last_run_id": self.last_run_id,
            "last_outcome": self.last_outcome,
            "consecutive_failures": self.consecutive_failures,
            "lease_run_id": self.lease_run_id,
            "lease_expires_at": self.lease_expires_at,
            "runs": self.runs,
            "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }

    def lease_is_live(self, now: float | None = None) -> bool:
        """True while a lease is unexpired, so a second run must stand down."""
        if not self.lease_run_id or not self.lease_expires_at:
            return False
        now = time.time() if now is None else now
        try:
            expires = calendar.timegm(
                time.strptime(self.lease_expires_at, "%Y-%m-%dT%H:%M:%SZ")
            )
        except ValueError:
            return False
        return expires > now

    def take_lease(self, run_id: str, seconds: float) -> None:
        self.lease_run_id = run_id
        self.lease_expires_at = _iso_in(seconds)

    def release_lease(self) -> None:
        self.lease_run_id = ""
        self.lease_expires_at = ""

    def record(self, entry: Mapping[str, Any]) -> None:
        self.runs.append(dict(entry))
        self.runs = self.runs[-20:]


# --------------------------------------------------------------------------- #
# SDK runtime
# --------------------------------------------------------------------------- #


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


# --------------------------------------------------------------------------- #
# Sandbox access
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class CommandResult:
    exit_code: int
    stdout: str
    stderr: str


class Sandbox:
    """Command execution inside one SDK workspace."""

    def __init__(self, workspace: Any) -> None:
        self.workspace = workspace

    def run(self, command: str, timeout: int = 300) -> CommandResult:
        result = self.workspace.execute_command(command, timeout=timeout)
        return CommandResult(
            exit_code=int(getattr(result, "exit_code", 1) or 0),
            stdout=str(getattr(result, "stdout", "") or ""),
            stderr=str(getattr(result, "stderr", "") or ""),
        )

    def check(self, command: str, timeout: int = 300) -> str:
        result = self.run(command, timeout=timeout)
        if result.exit_code != 0:
            detail = (result.stderr or result.stdout).strip().splitlines()
            raise ControllerError(
                f"Sandbox command failed ({result.exit_code}): "
                f"{detail[-1] if detail else command[:120]}"
            )
        return result.stdout

    def git(self, repo: str, *arguments: str, timeout: int = 300) -> str:
        command = " ".join(
            ["git", "-C", shlex.quote(repo), *(shlex.quote(str(a)) for a in arguments)]
        )
        return self.check(command, timeout=timeout)


def github_token(workspace: Any) -> str | None:
    """The provider token the sandbox's agent server holds, if any.

    ``clone_repos`` uses the same private accessor internally; the controller
    needs the value itself because it clones inside the sandbox rather than in
    its own process.
    """
    getter = getattr(workspace, "_get_secret_value", None)
    if not callable(getter):
        return None
    try:
        token = getter("github_token")
    except Exception as exc:  # noqa: BLE001 - no token is a valid state
        LOG.warning("Could not read the git token: %s", type(exc).__name__)
        return None
    return str(token) if token else None


def authenticated_url(settings: "Settings", token: str | None) -> str:
    """A clone URL that can push. The token is never logged."""
    base = settings.repository
    if not token or not base.startswith("https://"):
        return base
    prefix = "https://"
    return f"{prefix}x-access-token:{token}@{base[len(prefix):]}"


def clone_repository(
    sandbox: Sandbox,
    settings: "Settings",
    token: str | None,
    path: str,
    *,
    branch: str | None = None,
) -> str:
    """Clone inside the sandbox. ``clone_repos`` clones in the caller's process."""
    checkout = branch or settings.branch
    script = (
        f"rm -rf {shlex.quote(path)} && "
        f"git clone --quiet --branch {shlex.quote(checkout)} "
        f"{shlex.quote(authenticated_url(settings, token))} {shlex.quote(path)}"
    )
    result = sandbox.run(script, timeout=600)
    if result.exit_code != 0:
        detail = (result.stderr or result.stdout).strip().splitlines()
        raise ControllerError(
            f"Cloning {repository_slug(settings.repository)} into {path} failed: "
            f"{redact(detail[-1], [token] if token else []) if detail else 'no output'}"
        )
    LOG.info("Cloned %s into %s.", repository_slug(settings.repository), path)
    return path


def prepare_state_repository(
    sandbox: Sandbox, settings: "Settings", token: str | None
) -> str:
    """A clone used only to read and publish the durable state branch."""
    return clone_repository(sandbox, settings, token, STATE_REPO_DIR)


def read_state(sandbox: Sandbox, repository_path: str, settings: "Settings") -> ControllerState:
    """Load the durable state from its branch; fresh state when it is absent."""
    fetched = sandbox.run(
        f"cd {shlex.quote(repository_path)} && "
        f"git fetch --quiet --force origin {shlex.quote(settings.state_branch)} && "
        f"git show FETCH_HEAD:{STATE_FILE}",
        timeout=180,
    )
    if fetched.exit_code != 0:
        LOG.info(
            "No %s branch yet; starting with fresh controller state.",
            settings.state_branch,
        )
        return ControllerState()

    try:
        data = json.loads(fetched.stdout)
    except json.JSONDecodeError as exc:
        raise ControllerError(
            f"The stored controller state is not valid JSON: {exc}"
        ) from None
    return ControllerState.from_json(data)


def publish_state(
    sandbox: Sandbox, repository_path: str, settings: "Settings", state: ControllerState
) -> None:
    """Commit the state to its own branch, without touching the working tree."""
    payload = base64.b64encode(
        json.dumps(state.to_json(), indent=2, sort_keys=True).encode("utf-8")
    ).decode("ascii")
    message = f"controller state: run {state.last_run_id} {state.last_outcome}"
    script = f"""set -e
cd {shlex.quote(repository_path)}
git fetch --quiet --force origin {shlex.quote(settings.state_branch)} || true
BASE=$(git rev-parse --verify -q FETCH_HEAD || true)
printf '%s' '{payload}' | base64 -d > /tmp/ssp-state.json
BLOB=$(git hash-object -w /tmp/ssp-state.json)
INDEX=/tmp/ssp-state-index
rm -f "$INDEX"
if [ -n "$BASE" ]; then GIT_INDEX_FILE="$INDEX" git read-tree "$BASE"; else GIT_INDEX_FILE="$INDEX" git read-tree --empty; fi
GIT_INDEX_FILE="$INDEX" git update-index --add --cacheinfo 100644,"$BLOB",{STATE_FILE}
TREE=$(GIT_INDEX_FILE="$INDEX" git write-tree)
IDENTITY="-c user.name=openhands -c user.email=openhands@all-hands.dev"
if [ -n "$BASE" ]; then
  COMMIT=$(git $IDENTITY commit-tree "$TREE" -p "$BASE" -m {shlex.quote(message)})
else
  COMMIT=$(git $IDENTITY commit-tree "$TREE" -m {shlex.quote(message)})
fi
git push --quiet origin "$COMMIT:refs/heads/{settings.state_branch}"
rm -f "$INDEX" /tmp/ssp-state.json
"""
    sandbox.check(script, timeout=300)
    LOG.info("Controller state published to %s.", settings.state_branch)


# --------------------------------------------------------------------------- #
# Workspaces: one per run, plus the persistent development workspace
# --------------------------------------------------------------------------- #


def _cloud_api_url(env: Mapping[str, str]) -> str:
    return first_non_empty(
        env.get("OPENHANDS_CLOUD_API_URL"),
        env.get("OPENHANDS_HOST"),
        DEFAULT_HOST,
    )


def open_run_workspace(settings: "Settings", env: Mapping[str, str]) -> Any:
    """The sandbox this run's script executes in (torn down when the run ends)."""
    from openhands.workspace import OpenHandsCloudWorkspace

    return OpenHandsCloudWorkspace(
        local_agent_server_mode=True,
        cloud_api_url=_cloud_api_url(env),
        cloud_api_key=settings.api_key,
        keep_alive=True,
    )


def open_development_workspace(
    settings: "Settings", env: Mapping[str, str], state: ControllerState
) -> Any:
    """The persistent sandbox the development conversation lives in.

    Created on the first run, resumed by id afterwards. ``keep_alive`` stops the
    SDK deleting it when the context exits.
    """
    from openhands.workspace import OpenHandsCloudWorkspace

    kwargs: dict[str, Any] = {
        "cloud_api_url": _cloud_api_url(env),
        "cloud_api_key": settings.api_key,
        "keep_alive": True,
    }
    if state.sandbox_id:
        kwargs["sandbox_id"] = state.sandbox_id
    try:
        return OpenHandsCloudWorkspace(**kwargs)
    except Exception as exc:  # noqa: BLE001 - the sandbox may be gone
        if state.sandbox_id:
            raise ControllerError(
                "The persistent development sandbox "
                f"{state.sandbox_id} could not be resumed: {type(exc).__name__}: {exc}"
            ) from None
        raise ControllerError(
            f"Could not create the development sandbox: {type(exc).__name__}: {exc}"
        ) from None


def workspace_sandbox_id(workspace: Any) -> str | None:
    """The sandbox id a workspace is actually attached to, new or resumed."""
    for attribute in ("sandbox_id", "_sandbox_id"):
        value = getattr(workspace, attribute, None)
        if value:
            return str(value)
    return None


def ensure_repository(
    sandbox: Sandbox,
    settings: "Settings",
    state: ControllerState,
    token: str | None,
) -> str:
    """Return the repository path, cloning once when it is not there yet."""
    path = state.repo_path or DEV_REPO_DIR
    if sandbox.run(f"test -d {shlex.quote(path)}/.git", timeout=60).exit_code == 0:
        LOG.info("Reusing the existing working copy at %s.", path)
    else:
        clone_repository(sandbox, settings, token, path)

    branch = state.branch or DEFAULT_DEVELOPMENT_BRANCH
    sandbox.run(
        f"cd {shlex.quote(path)} && "
        f"git checkout -q -B {shlex.quote(branch)} --track "
        f"origin/{shlex.quote(branch)} 2>/dev/null || "
        f"git checkout -q -B {shlex.quote(branch)}",
        timeout=120,
    )
    sandbox.run(
        f"git -C {shlex.quote(path)} config user.name openhands && "
        f"git -C {shlex.quote(path)} config user.email openhands@all-hands.dev",
        timeout=60,
    )
    return path


def repository_slug(repository: str) -> str:
    text = repository.strip().rstrip("/")
    if text.endswith(".git"):
        text = text[: -len(".git")]
    if "://" in text:
        text = text.split("://", 1)[1]
    if text.startswith("git@"):
        text = text[len("git@") :].replace(":", "/", 1)
    parts = [part for part in text.split("/") if part]
    return "/".join(parts[-2:]).lower()


def pull_request_belongs_to_repository(url: str, repository: str) -> bool:
    if not url.startswith("https://"):
        return False
    slug = repository_slug(repository)
    lowered = url.lower()
    return f"github.com/{slug}/pull/" in lowered or f"github.com/{slug}/pulls/" in lowered


def verify_repository(
    sandbox: Sandbox, repository_path: str, settings: "Settings"
) -> dict[str, str]:
    """Prove the sandbox holds the expected repository before the agent runs."""
    remote = sandbox.git(repository_path, "remote", "get-url", "origin").strip()
    if repository_slug(remote) != repository_slug(settings.repository):
        raise ControllerError(
            f"The working copy's origin is {repository_slug(remote)}, not "
            f"{repository_slug(settings.repository)}"
        )
    return {
        "toplevel": sandbox.git(repository_path, "rev-parse", "--show-toplevel").strip(),
        "remote": remote,
        "branch": sandbox.git(repository_path, "rev-parse", "--abbrev-ref", "HEAD").strip(),
        "dirty": sandbox.git(repository_path, "status", "--porcelain").strip(),
        "head": sandbox.git(repository_path, "rev-parse", "HEAD").strip(),
    }


# --------------------------------------------------------------------------- #
# Conversation: one identity, resumed every run
# --------------------------------------------------------------------------- #


def build_agent_prompt(
    settings: "Settings", state: ControllerState, repository_path: str
) -> str:
    return f"""You are the Sheet Set Pro development agent for Mitchell's Metal Roofing (Bendigo, VIC).

This is a continuing conversation. Earlier turns hold decisions, findings and unfinished work: read them before you start, and do not repeat work that is already done.

Repository: {settings.repository}
Working copy: {repository_path}
Work on branch: {state.branch}

The product: an offline-first roofing measurement, layout, estimating and job-management application (React, TypeScript, Vite, Capacitor, Supabase/PostGIS, MapLibre, Three.js, and Python/FastAPI for AI services). The spine is Customer -> Job -> Roof -> Measurement -> Validation -> Layout -> Materials -> Estimate -> Quote -> Invoice -> Payment.

Rules that are not negotiable:
- AI proposes, spatial systems measure, deterministic engines calculate, the operator validates. Never let AI approve a manufacturing-critical measurement.
- Preserve measurement provenance, uncertainty, revision history, operator approvals and manufacturing release gates. Integer millimetres and cents for critical arithmetic.
- Out of scope, permanently: accounting integrations (Xero/MYOB), supplier integrations or portals, customer portals, payroll, paid services, public deployment.

THIS RUN'S TASK
{state.next_task}

HOW TO WORK
1. Inspect the code and documentation for this task before changing anything.
2. Make the smallest coherent change that actually completes it. Keep the existing architecture.
3. Add or update tests. Run what applies: `npm test`, `npx tsc --noEmit`, `npm run build`, `pytest`. Fix what your change breaks.
4. Commit on `{state.branch}` with a clear message and push it to origin.
5. Open or update a pull request for the branch. Never merge it: feature pull requests need the owner's review.
6. Do not touch secrets, credentials, CI permissions, billing or deployment. No new paid services.
7. Aim to finish within 15 minutes of work and commit early, so partial progress is durable.
8. If the task cannot be completed safely, stop and report OUTCOME: blocked with the reason.

END YOUR FINAL MESSAGE WITH EXACTLY THESE FOUR LINES
OUTCOME: progress|blocked|complete
NEXT_TASK: <one sentence: the next concrete development task>
SUMMARY: <one line: what you changed and verified>
PR: <pull request URL, or none>
"""


@dataclass
class SessionResult:
    report: AgentReport
    progress: "Progress"
    conversation_id: str
    cost: float | None
    repository_path: str
    sandbox_id: str | None = None
    interrupted: bool = False


@dataclass(frozen=True)
class Progress:
    new_commits: frozenset[str]
    pushed_commits: frozenset[str]
    head: str
    dirty: bool

    @property
    def has_pushed_commit(self) -> bool:
        return bool(self.pushed_commits)


def _conversation_cost(conversation: Any) -> float | None:
    try:
        metrics = conversation.conversation_stats.get_combined_metrics()
        value = metrics.accumulated_cost
        return float(value) if value is not None else None
    except Exception:  # noqa: BLE001 - cost is advisory
        return None


def _commit_set(
    sandbox: Sandbox, repository_path: str, *revision_arguments: str
) -> frozenset[str]:
    output = sandbox.git(repository_path, "rev-list", *revision_arguments, timeout=180)
    return frozenset(line.strip() for line in output.splitlines() if line.strip())


def verify_progress(
    sandbox: Sandbox,
    repository_path: str,
    commits_before: frozenset[str],
    report: AgentReport,
    settings: "Settings",
) -> Progress:
    """Fetch, then check the agent's claim against what the remote actually has."""
    try:
        sandbox.git(repository_path, "fetch", "--all", "--prune", "--quiet", timeout=300)
    except ControllerError as exc:
        LOG.warning("Post-run fetch failed: %s", exc)

    after = _commit_set(sandbox, repository_path, "--all")
    remote = _commit_set(sandbox, repository_path, "--remotes")
    new_commits = after - commits_before
    pushed = new_commits & remote
    head = sandbox.git(repository_path, "rev-parse", "HEAD").strip()
    dirty = bool(sandbox.git(repository_path, "status", "--porcelain").strip())

    if report.outcome == "progress" and not pushed:
        raise ProgressError(
            "The agent reported progress but no new commit is reachable from a "
            "remote-tracking ref, so nothing was pushed."
        )
    if report.pr_url and not pull_request_belongs_to_repository(
        report.pr_url, settings.repository
    ):
        raise ReportError(
            f"The reported pull request {report.pr_url} does not belong to "
            f"{repository_slug(settings.repository)}"
        )
    return Progress(new_commits=new_commits, pushed_commits=pushed, head=head, dirty=dirty)


def run_development_session(
    settings: "Settings",
    env: Mapping[str, str],
    *,
    state: ControllerState,
) -> SessionResult:
    """Resume the persistent sandbox and conversation, then run one turn."""
    from openhands.sdk import Conversation, RemoteConversation
    from openhands.sdk.automation import automation_conversation_kwargs
    from openhands.tools.preset.default import get_default_agent

    development = open_development_workspace(settings, env, state)
    with development as workspace:
        sandbox_id = workspace_sandbox_id(workspace)
        if sandbox_id:
            LOG.info("Development sandbox %s.", sandbox_id)
        dev_sandbox = Sandbox(workspace)
        repository_path = ensure_repository(
            dev_sandbox, settings, state, github_token(workspace)
        )
        repository = verify_repository(dev_sandbox, repository_path, settings)
        LOG.info(
            "Repository %s on branch %s (%s), tree %s.",
            repository_slug(repository["remote"]),
            repository["branch"],
            repository["head"][:8],
            "dirty" if repository["dirty"] else "clean",
        )

        commits_before = _commit_set(dev_sandbox, repository_path, "--all")

        token = github_token(workspace)
        llm = workspace.get_llm()
        agent = get_default_agent(llm=llm, cli_mode=True)

        conversation_id = _optional_str(state.conversation_id)
        if conversation_id:
            try:
                conversation = RemoteConversation.attach(
                    workspace, uuid.UUID(conversation_id)
                )
            except Exception as exc:  # noqa: BLE001 - never fall back silently
                raise ControllerError(
                    f"The persistent conversation {conversation_id} could not be "
                    f"resumed on sandbox {state.sandbox_id}: "
                    f"{type(exc).__name__}. Refusing to start a replacement."
                ) from None
            LOG.info("Resumed conversation %s.", conversation_id)
        else:
            conversation = Conversation(
                agent=agent,
                workspace=workspace,
                delete_on_close=False,
                **automation_conversation_kwargs(),
            )
            conversation_id = str(conversation.id)
            LOG.info("Created the persistent conversation %s.", conversation_id)

        if token:
            try:
                conversation.update_secrets({"GITHUB_TOKEN": token})
            except Exception as exc:  # noqa: BLE001 - the remote already has it
                LOG.warning("Could not inject the git token: %s", type(exc).__name__)

        cost: float | None = None
        interrupted = False
        try:
            conversation.send_message(
                build_agent_prompt(settings, state, repository_path)
            )
            try:
                conversation.run(
                    blocking=True,
                    poll_interval=5.0,
                    timeout=float(settings.conversation_budget_seconds),
                )
            except Exception as exc:  # noqa: BLE001 - ERROR, STUCK and timeouts
                interrupted = True
                LOG.warning("The turn did not finish: %s", type(exc).__name__)
                try:
                    conversation.stop()
                except Exception as stop_exc:  # noqa: BLE001
                    LOG.warning("Stopping failed: %s", type(stop_exc).__name__)
            status = execution_status(conversation)
            if status in {"ERROR", "STUCK", "WAITING_FOR_CONFIRMATION"}:
                interrupted = True
            LOG.info("Conversation finished with status %s.", status or "unknown")
            cost = _conversation_cost(conversation)
            report = parse_agent_report(final_agent_text(conversation.state.events))
        finally:
            try:
                conversation.close()
            except Exception as exc:  # noqa: BLE001 - closing must not mask errors
                LOG.warning("conversation.close() failed: %s", type(exc).__name__)

        progress = verify_progress(
            dev_sandbox, repository_path, commits_before, report, settings
        )
        if interrupted:
            LOG.warning("The run was interrupted at its time budget.")

    return SessionResult(
        report=report,
        progress=progress,
        conversation_id=conversation_id,
        cost=cost,
        repository_path=repository_path,
        sandbox_id=sandbox_id,
        interrupted=interrupted,
    )


# --------------------------------------------------------------------------- #
# Orchestration
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class Decision:
    action: str  # "dispatch" | "stop"
    reason: str


def decide(report: AgentReport, progress: Progress, interrupted: bool) -> Decision:
    """Whether this run should hand over to another one."""
    if report.outcome in {"blocked", "complete"}:
        return Decision("stop", f"the agent reported {report.outcome}")
    if not progress.has_pushed_commit:
        return Decision("stop", "no pushed commit to continue from")
    if interrupted:
        return Decision("dispatch", "the run hit its budget with pushed progress")
    return Decision("dispatch", "verified pushed progress")


def main(
    *,
    environ: Mapping[str, str] | None = None,
    transport: Transport | None = None,
    session_runner: Callable[..., SessionResult] | None = None,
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

    # Every SDK import below needs the run-local interpreter, so switch to it
    # before anything else touches ``openhands``.
    try:
        ensure_sdk_runtime()
    except ControllerError as exc:
        LOG.error("Controller cannot start: %s", exc)
        ledger.send(TERMINAL_FAILURE, error=str(exc))
        return 1

    LOG.info(
        "Run %s of automation %s (repository %s, branch %s)",
        settings.run_id,
        settings.automation_id,
        settings.repository,
        settings.branch,
    )

    state: ControllerState | None = None
    sandbox: Sandbox | None = None
    state_repo: str = ""
    conversation_id: str | None = None
    cost: float | None = None

    try:
        runs = client.list_runs(settings.automation_id)
        if another_run_is_active(runs, settings.run_id):
            LOG.warning("Another run of this automation is pending or running; skipping.")
            ledger.send(TERMINAL_SUCCESS)
            return 0

        # The SDK posts its own callback from workspace __exit__, before anything
        # is verified. Hiding the URL leaves the controller the single owner.
        with hidden_env(("AUTOMATION_CALLBACK_URL",)):
            with open_run_workspace(settings, env) as run_workspace:
                sandbox = Sandbox(run_workspace)
                token = github_token(run_workspace)
                state_repo = prepare_state_repository(sandbox, settings, token)
                state = read_state(sandbox, state_repo, settings)

                if state.lease_is_live() and state.lease_run_id != settings.run_id:
                    LOG.warning(
                        "Another run (%s) holds an unexpired lease until %s; skipping.",
                        state.lease_run_id,
                        state.lease_expires_at,
                    )
                    ledger.send(TERMINAL_SUCCESS)
                    return 0

                state.take_lease(settings.run_id, settings.lease_seconds)
                state.last_run_id = settings.run_id

                runner = session_runner or run_development_session
                result = runner(settings, env, state=state)
                conversation_id = result.conversation_id
                cost = result.cost
                decision = decide(result.report, result.progress, result.interrupted)
                LOG.info(
                    "Agent outcome: %s (%s)", result.report.outcome, decision.reason
                )

                state.conversation_id = result.conversation_id
                state.sandbox_id = result.sandbox_id or state.sandbox_id
                if result.report.next_task:
                    state.next_task = result.report.next_task
                state.last_outcome = result.report.outcome
                state.consecutive_failures = 0
                state.release_lease()
                state.record(
                    {
                        "run_id": settings.run_id,
                        "outcome": result.report.outcome,
                        "summary": result.report.summary,
                        "pr": result.report.pr_url,
                        "conversation_id": result.conversation_id,
                        "head": result.progress.head,
                        "new_commits": len(result.progress.new_commits),
                        "pushed_commits": len(result.progress.pushed_commits),
                        "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    }
                )
                publish_state(sandbox, state_repo, settings, state)

                if decision.action == "stop":
                    ledger.send(
                        TERMINAL_SUCCESS,
                        conversation_id=result.conversation_id,
                        cost=result.cost,
                    )
                    LOG.warning("Stopping the loop: %s", decision.reason)
                    return 0

                # Dispatch before the callback: a dispatched successor is what
                # keeps the chain alive if the callback then fails.
                client.dispatch(settings.automation_id)
                ledger.send(
                    TERMINAL_SUCCESS,
                    conversation_id=result.conversation_id,
                    cost=result.cost,
                )
                LOG.info(
                    "Continuation dispatched. Next task: %s", result.report.next_task
                )
                return 0

    except Exception as exc:  # noqa: BLE001 - the run must always end in a callback
        message = redact(f"{type(exc).__name__}: {exc}", secrets)
        LOG.error(
            "Automation controller failed: %s\n%s",
            message,
            redact(traceback.format_exc(), secrets),
        )
        if state is not None and sandbox is not None:
            # Keep the sandbox and the conversation: only the lease is released,
            # so the chain can be restarted without losing context.
            state.consecutive_failures += 1
            state.last_outcome = "failed"
            state.release_lease()
            state.record(
                {
                    "run_id": settings.run_id,
                    "outcome": "failed",
                    "error": message[:500],
                    "conversation_id": state.conversation_id,
                    "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                }
            )
            try:
                publish_state(sandbox, state_repo, settings, state)
            except Exception as publish_exc:  # noqa: BLE001
                LOG.error("Could not publish state: %s", type(publish_exc).__name__)
        ledger.send(
            TERMINAL_FAILURE,
            error=message,
            conversation_id=conversation_id,
            cost=cost,
        )
        return 1


if __name__ == "__main__":
    sys.exit(main())
