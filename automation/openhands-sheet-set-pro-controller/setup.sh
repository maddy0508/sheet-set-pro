#!/usr/bin/env bash
#
# Prepare the automation run environment for the Sheet Set Pro controller.
#
# The automation service executes this script from the *checkout root* of the
# automation's source repository (see openhands/automation/execution.py:
# `cd "$work_dir" && bash "$AUTOMATION_PLUGIN_ROOT/setup.sh"`), so the script
# moves to its own directory first and builds the environment beside itself.
# The entrypoint then runs with `cwd` = plugin root, which is why `.venv/bin`
# is reachable from `python3 scripts/main.py` via the re-exec in main.py.
#
# The SDK version is taken from the automation service (the stock plugin-spec
# preset does the same) so a service upgrade rolls out a matching SDK instead
# of silently installing an incompatible one from PyPI.
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v uv >/dev/null 2>&1; then
    curl -LsSf https://astral.sh/uv/install.sh | sh
fi

export PATH="$HOME/.local/bin:$PATH"

# Best-effort progress marker for the automation dashboard; never fatal.
if [ -n "${AUTOMATION_PHASE_URL:-}" ]; then
    PHASE_TOKEN="${AUTOMATION_CALLBACK_API_KEY:-${OPENHANDS_API_KEY:-}}"
    if [ -n "$PHASE_TOKEN" ]; then
        curl -sf -m 5 -X POST "$AUTOMATION_PHASE_URL" \
            -H "Authorization: Bearer $PHASE_TOKEN" \
            -H "Content-Type: application/json" \
            -d '{"phase": "Installing dependencies"}' >/dev/null 2>&1 || true
    fi
fi

SDK_VERSION=""
if [ -n "${AUTOMATION_API_URL:-}" ]; then
    SDK_VERSION=$(curl -sf -m 20 "${AUTOMATION_API_URL%/}/sdk-version" \
        | python3 -c "import json,sys; print(json.load(sys.stdin).get('version',''))" 2>/dev/null || true)
fi

# <3.14 keeps uv off free-threaded builds, where the SDK does not install.
uv venv .venv --python 'cpython>=3.12,<3.14' --quiet

VENV_PYTHON=.venv/bin/python
if [ ! -x "$VENV_PYTHON" ]; then
    VENV_PYTHON=.venv/Scripts/python.exe
fi
if [ ! -x "$VENV_PYTHON" ]; then
    echo "[setup] ERROR: no python executable in .venv" >&2
    exit 1
fi

if [ -n "$SDK_VERSION" ]; then
    echo "[setup] Installing OpenHands SDK ${SDK_VERSION} from PyPI"
    PINNED="==${SDK_VERSION}"
else
    echo "[setup] Service SDK version unavailable; installing the latest SDK" >&2
    PINNED=""
fi

uv pip install --python "$VENV_PYTHON" --quiet \
    "openhands-sdk${PINNED}" \
    "openhands-tools${PINNED}" \
    "openhands-workspace${PINNED}"

if [ -f requirements.txt ]; then
    uv pip install --python "$VENV_PYTHON" --quiet -r requirements.txt
fi

if ! "$VENV_PYTHON" -c 'import openhands.sdk, openhands.workspace; import openhands.tools.preset.default'; then
    echo "[setup] ERROR: the OpenHands SDK is not importable from .venv" >&2
    exit 1
fi

echo "Sheet Set Pro automation dependencies installed."
