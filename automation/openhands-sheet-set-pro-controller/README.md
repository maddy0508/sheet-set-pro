# Sheet Set Pro — autonomous development controller

An OpenHands Cloud automation plugin that runs **one AI development session per
run**, verifies that the session produced real, pushed work, and then
**dispatches the next run of the same automation**. The hourly cron schedule is
a recovery net for runs that die before they can dispatch a successor.

Repository: `maddy0508/sheet-set-pro` · Plugin path:
`automation/openhands-sheet-set-pro-controller` · Entrypoint: `scripts/main.py`

---

## 1. What one run does

```
cron (hourly)  ──► run starts on an Agent Server
                     │
   1. read env: automation id, run id, callback, Cloud key
   2. GET  /v1/{automation}/runs      ──► is another run PENDING/RUNNING?
                     │                    yes → send COMPLETED, stop (no duplicate work)
   3. open SDK workspace (Cloud sandbox, local agent-server mode)
   4. clone sheet-set-pro @ main, fetch, record rev-list --all
   5. Conversation(agent, workspace)  ──► the AI investigates and implements one task
   6. refresh_from_server() → require FINISHED
   7. read .openhands/autonomous-run-result.json (untracked)
   8. verify: new commits · pushed to a remote ref · PR URL for this repo · next_task
   9. progress → POST /v1/{automation}/dispatch   (successor)
      blocked / complete → PATCH /v1/{automation} {"state":"INACTIVE"}
  10. exactly one completion callback: COMPLETED or FAILED
```

A conversation that "finished" is **not** treated as success. Steps 8 and the
policy in section 6 decide the outcome.

## 2. Recovery schedule vs. self-dispatch

| Mechanism | Role |
| --- | --- |
| Self-dispatch (`POST /v1/{id}/dispatch`) | Normal continuation. Each run queues the next one. |
| Cron (`0 * * * *`, Australia/Melbourne) | Recovery. If a run crashes before dispatching, the next hour starts one. |

The duplicate guard (`another_run_is_active`) stops the hourly trigger from
starting a second session while a queued or running one exists. It is a
*timing-based* check over the run list, **not** a distributed lock — two runs
listing history at the same instant can both see nothing. See limitations.

## 3. How the AI conversation is started

Inside the SDK workspace (`OpenHandsCloudWorkspace(local_agent_server_mode=True,
cloud_api_url=..., cloud_api_key=$OPENHANDS_API_KEY, keep_alive=True)`):

```python
clone    = workspace.clone_repos([{"url": repository, "ref": branch}])
llm      = workspace.get_llm(profile_name=AUTOMATION_LLM_PROFILE_NAME or None)
agent    = get_default_agent(llm=llm, cli_mode=True)
conversation = Conversation(agent=agent, workspace=workspace,
                            **automation_conversation_kwargs())
conversation.send_message(build_agent_prompt(...))
conversation.run()
conversation.refresh_from_server()          # authoritative status
assert conversation.execution_status.value == "finished"
conversation.close()
```

The prompt (`build_agent_prompt`) contains the working-copy path, the report
path, the architecture rules, the exclusions (no Xero/MYOB, no supplier work,
no paid services, no public deployments, no merges) and the report contract.
The agent commits to `openhands/<topic>`, pushes and opens or updates a pull
request — it never merges.

## 4. The result report contract

The agent writes `.openhands/autonomous-run-result.json` **in the working copy,
untracked** (`.openhands/` is already ignored; the file is listed explicitly in
`.gitignore`):

```json
{
  "outcome": "progress",
  "summary": "What was actually completed.",
  "next_task": "The next specific task, or an empty string if not applicable.",
  "evidence": ["Commands actually run and their results.", "Commit hashes."],
  "pull_requests": ["https://github.com/maddy0508/sheet-set-pro/pull/15"],
  "blockers": []
}
```

Validation (`validate_report`) requires: a known `outcome`; a non-empty
`summary`; a non-empty `evidence` list; a `pull_requests` list; a `next_task`
for `progress`; at least one blocker for `blocked`. A report that is missing,
unparseable, committed, or contradicted by the repository makes the run FAIL.

## 5. What decides continuation

| Agent outcome | Repository evidence | Result |
| --- | --- | --- |
| `progress` | new commits, ≥1 pushed to a remote ref, PR URL for this repo, next_task | dispatch successor, callback COMPLETED |
| `progress` | anything missing | run FAILED, automation disabled |
| `blocked` | — | automation disabled, callback COMPLETED (deliberate stop) |
| `complete` | — | automation disabled, callback COMPLETED (deliberate stop) |
| any | conversation status ≠ FINISHED, exception, missing report | callback FAILED, automation disabled |
| any | dispatch fails after 3 attempts | callback FAILED, automation disabled |

"Pushed" is proven with `git rev-list --remotes` after a post-run `git fetch`:
a commit that exists only in the sandbox does not count.

## 6. Environment variables

OpenHands Cloud injects these; do not invent values for them.

| Variable | Purpose |
|---|---|
| `OPENHANDS_API_KEY` | Existing Cloud API key; Automation Service Bearer auth and the SDK's `cloud_api_key` |
| `OPENHANDS_CLOUD_API_URL` | SDK connection to OpenHands Cloud |
| `AUTOMATION_EVENT_PAYLOAD` | Supplies the current automation ID (and trigger metadata) |
| `AUTOMATION_RUN_ID` | Identifies the current run |
| `AUTOMATION_CALLBACK_URL` | Completion callback endpoint |
| `AUTOMATION_CALLBACK_API_KEY` | Callback authentication when separately supplied; falls back to `OPENHANDS_API_KEY` (the same per-user key in Cloud mode) |
| `AUTOMATION_API_URL` | Automation Service root, `.../api/automation`; all REST calls are `{AUTOMATION_API_URL}/v1/...` |
| `AUTOMATION_PHASE_URL` | Optional progress-marker endpoint used by `setup.sh` |
| `AUTOMATION_CONFIG_PATH` | JSON file holding the plugin form config (see below) |
| `AUTOMATION_LLM_PROFILE_NAME` | Optional LLM profile for `workspace.get_llm()` |
| `SESSION_API_KEY` / `OH_SESSION_API_KEYS_0` | Sandbox/agent-server session authentication, read by the SDK |
| `SANDBOX_ID` | Cloud sandbox identifier read by the SDK |
| `SHEET_SET_PRO_REPOSITORY` | Sheet Set Pro repository (config or environment) |
| `SHEET_SET_PRO_BRANCH` | Branch cloned at run start; defaults to `main` |
| `LOG_LEVEL` | Optional logging level (`INFO` by default) |

`SHEET_SET_PRO_REPOSITORY` and `SHEET_SET_PRO_BRANCH` are delivered as **plugin
config in a JSON file** at `AUTOMATION_CONFIG_PATH`, not as environment
variables. The environment variables of the same name are accepted so a run can
be started by hand; the environment wins over the file.

### Credentials

* The existing secret **`OPENHANDS_API_KEY`** is reused. No key is created,
  renamed, rotated or stored by this plugin.
* The value is read from the environment only. It is never printed, written to
  a file, committed, or included in the agent's task instructions.
* Three credentials stay distinct: `OPENHANDS_API_KEY` (Cloud/Automation API),
  `SESSION_API_KEY`/`OH_SESSION_API_KEYS_0` (agent-server session) and
  `AUTOMATION_CALLBACK_API_KEY` (completion callback). The callback key falls
  back to the Cloud key because the dispatcher sets both to the same per-user
  key in Cloud mode — never the other way round.
* `redact()` plus a logging filter scrub known secret values, `Bearer` tokens,
  clone-URL credentials and `Authorization` headers from logs, exceptions and
  callback bodies.

## 7. Automation Service API used

All paths are under `{AUTOMATION_API_URL}/v1`, authenticated with
`Authorization: Bearer $OPENHANDS_API_KEY`.

| Call | Purpose |
| --- | --- |
| `GET  /{automation_id}/runs?limit=20` | run history (newest first; `runs`, `total`, `status_counts`) |
| `POST /{automation_id}/dispatch` | queue the next run (201, `PENDING`) |
| `PATCH /{automation_id}` body `{"state":"INACTIVE"}` or `{"state":"ACTIVE"}` | stop / re-enable |
| `POST /runs/{run_id}/complete` | the one completion callback (`COMPLETED`/`FAILED`, optional `conversation_id`, `cost`, `error`) |

`enabled: true|false` on `PATCH` is deprecated in current service versions;
`state` is used instead. A manual dispatch still runs on a disabled automation,
which is why the README documents re-enabling before dispatching.

## 8. Creating the automation (after this PR is merged)

1. Merge this pull request into `main`. The plugin is fetched from the
   repository at creation time, so it must be on `main` first.
2. In **Settings → Secrets**, confirm `OPENHANDS_API_KEY` exists (it already
   does). Nothing else is needed.
3. Create the automation:

```bash
curl -X POST "${OPENHANDS_HOST:-https://app.all-hands.dev}/api/automation/v1/plugin-spec" \
  -H "Authorization: Bearer ${OPENHANDS_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Sheet Set Pro Autonomous Development",
    "plugin": {
      "source": "github:maddy0508/sheet-set-pro",
      "repo_path": "automation/openhands-sheet-set-pro-controller",
      "ref": "main"
    },
    "config": {
      "SHEET_SET_PRO_REPOSITORY": "https://github.com/maddy0508/sheet-set-pro",
      "SHEET_SET_PRO_BRANCH": "main"
    },
    "trigger": {
      "type": "cron",
      "schedule": "0 * * * *",
      "timezone": "Australia/Melbourne"
    },
    "timeout": 1800
  }'
```

4. Read the returned `id` and watch the first run (section 9). The setup script
   installs the SDK into `.venv` from the service's `/sdk-version`; expect the
   first run to spend a couple of minutes there.
5. Dispatch the first run by hand once, so the chain starts immediately:

```bash
curl -X POST "https://app.all-hands.dev/api/automation/v1/${AUTOMATION_ID}/dispatch" \
  -H "Authorization: Bearer ${OPENHANDS_API_KEY}"
```

## 9. Operating the automation

Inspect run history:

```bash
curl -s "https://app.all-hands.dev/api/automation/v1/${AUTOMATION_ID}/runs?limit=20" \
  -H "Authorization: Bearer ${OPENHANDS_API_KEY}" | jq '.runs[] | {id,status,current_phase,error_detail,completed_at}'
```

Manual dispatch (also the way to resume a chain):

```bash
curl -X POST "https://app.all-hands.dev/api/automation/v1/${AUTOMATION_ID}/dispatch" \
  -H "Authorization: Bearer ${OPENHANDS_API_KEY}"
```

Re-enable after a `blocked`, `complete` or failed run:

```bash
curl -X PATCH "https://app.all-hands.dev/api/automation/v1/${AUTOMATION_ID}" \
  -H "Authorization: Bearer ${OPENHANDS_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"state":"ACTIVE"}'
```

Then dispatch the first run by hand: the cron trigger only fires on the hour,
and a re-enabled automation does not resume the chain by itself.

The runs list is the only read view of a run; there is no `GET /v1/runs/{id}`.
A run with no completion callback is terminated by the service watchdog.

## 10. Known limitations

* **Concurrency is best-effort.** The active-run check is a read over the run
  list, not an atomic lock. Two runs can race. Duplicate pushes are unlikely to
  lose work (each run works on its own branch), but they waste a session.
* **Conversation success ≠ product success.** Dispatch and COMPLETED mean "the
  run did verified work and queued another". Pull requests still need review;
  nothing here proves the application is production-ready or that a
  manufacturing claim is validated.
* **Disabling on failure is deliberate but blunt.** A transient failure (model
  error, network) stops the chain until someone re-enables it. This prevents a
  broken loop from burning conversations, at the cost of manual recovery.
* **Timeout budget.** `timeout: 1800` must exceed setup plus the agent session.
  If the watchdog kills a run mid-session, the work in that sandbox is lost.
* **Setup requires PyPI and the service `/sdk-version` endpoint.** If the version
  cannot be read, the latest SDK is installed as a fallback and may mismatch the
  service.
* **The report is self-declared.** The controller cross-checks commits, push and
  PR URLs, but cannot audit the *content* of the work. That is what review is
  for.
* **Local Agent Canvas mode** (no `SANDBOX_ID`) is not exercised by this
  controller: it always opens a Cloud workspace. A local backend would need
  `RemoteWorkspace(host=AGENT_SERVER_URL, ...)` instead.
* **Nothing here is operationally validated.** The automation develops the
  application; only the owner can certify business rules and manufacturing
  output.

## 11. Audit notes — deviations from the draft snippet

Each change below is required by the current service and SDK source
(`OpenHands/automation`, `OpenHands/software-agent-sdk`), not a preference:

1. **Base URL.** The draft hardcoded `{host}/api/automation/v1`. The dispatcher
   sets `AUTOMATION_API_URL` to the service root and builds callback URLs as
   `{root}/v1/...`, so the controller uses `AUTOMATION_API_URL` and appends
   `/v1`. Enterprise prefixes therefore work.
2. **Callback ownership.** `OpenHandsCloudWorkspace.__exit__` calls
   `_send_completion_callback` with `COMPLETED` before verification runs, and a
   terminal run rejects a later `/complete` (409). The controller hides
   `AUTOMATION_CALLBACK_URL` from `os.environ` for the workspace lifetime and
   sends exactly one callback itself (`CallbackLedger`), treating 409 as "the
   first answer stands" rather than a new failure.
3. **`enabled` is deprecated.** Disable/enable uses `PATCH {"state": ...}`.
4. **Plugin config is a file.** It arrives at `AUTOMATION_CONFIG_PATH`; the
   draft assumed environment variables. Both are supported.
5. **Dispatch order.** The successor is dispatched *before* the COMPLETED
   callback: if the callback fails afterwards, the chain still continues.
6. **Pinned SDK.** `setup.sh` installs the SDK version the service reports
   (`/sdk-version`) into a run-local `.venv`, matching the stock preset, instead
   of installing into the system interpreter.
7. **Verification.** New commits alone do not count: a commit must be reachable
   from a remote ref, the PR URL must belong to this repository, and the report
   must not be committed.
8. **Run history parsing.** `GET /{id}/runs` returns an object with `runs`
   (plus `total` and `status_counts`), not a bare array.
9. **`POST /runs/{id}/complete` schema** is strict (`extra="forbid"`): only
   `status`, `run_id`, `conversation_id`, `error`, `cost`, `blocking_factor`,
   `task_outcome` are sent.

## 12. Local verification

```bash
python3 -m unittest discover \
  -s automation/openhands-sheet-set-pro-controller/tests \
  -t automation/openhands-sheet-set-pro-controller -v
```

59 stdlib-only tests: report contract, PR URL ownership, git evidence against
throwaway repositories (pushed, unpushed and committed-report cases),
duplicate-run guard, Bearer auth, redaction, single callback, 409 handling,
config precedence, dispatch ordering and the failure/blocked/complete paths.
Two of them drive the real `run_development_session` through a stand-in SDK that
mirrors the verified surface (workspace clone, `get_llm`, `Conversation`,
`refresh_from_server`, status check), so the wiring is exercised without a live
OpenHands account. CI runs the same command.
