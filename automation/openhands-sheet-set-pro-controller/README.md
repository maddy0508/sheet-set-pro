# Sheet Set Pro — persistent autonomous development controller

An OpenHands Cloud automation that develops Sheet Set Pro one verified step at a
time, inside **one persistent conversation** and **one persistent workspace**,
and then dispatches its own successor run.

- Automation: `Sheet Set Pro Autonomous Development` (`6ef0998d-470b-445c-b412-0b5c4a8828b1`)
- Repository: `maddy0508/sheet-set-pro`
- Plugin: `github:maddy0508/sheet-set-pro`, `repo_path=automation/openhands-sheet-set-pro-controller`

## 1. What one run does

1. Refuses to start when another run of the same automation is `PENDING`/`RUNNING`,
   or when the stored lease is still live.
2. Reads the durable controller state from the `automation/state` branch.
3. Resumes the persistent development sandbox (`sandbox_id` in the state) or
   creates it on the first run. The controller never deletes it.
4. Verifies the working copy: origin is this repository, plus branch, HEAD and tree
   state. It is cloned once, and only once.
5. Resumes the persistent conversation (`conversation_id` in the state) with
   `RemoteConversation.attach`. If that conversation is gone it **stops**; it never
   starts a replacement.
6. Sends the stored `next_task` as a turn, runs it under a wall-clock budget, and
   interrupts the conversation if the budget is exhausted.
7. Reads the agent's trailer (`OUTCOME`, `NEXT_TASK`, `SUMMARY`, `PR`), then checks
   the claim against the repository: a `progress` outcome needs a new commit
   reachable from a remote-tracking ref.
8. Publishes the updated state, dispatches the successor run, and sends the run's
   single completion callback.

The sandbox and conversation ids are published **before** the turn starts, so a run
that dies mid-turn still leaves the next run a way back to the same pair.

## 2. Continuity

| Thing | Where it lives | How it is reused |
| --- | --- | --- |
| Conversation | agent server of the development sandbox | `RemoteConversation.attach(workspace, conversation_id)` |
| Workspace | Cloud sandbox created on the first run | `OpenHandsCloudWorkspace(sandbox_id=…, keep_alive=True)` |
| Repository | that sandbox's filesystem | reused in place; `git fetch` only |
| Controller state | `automation/state` branch | read at start, committed at the end |

The state branch is deliberately orphaned (no parent commit) so its history stays a
compact audit trail of runs instead of mixing with `main`.

## 3. Scheduling

The automation has **no cron schedule**. Its trigger is an event trigger for a
source nothing posts to (`sheet-set-pro-controller`), which the Automation Service
requires because `trigger` is a non-nullable column. Every run after the first is
started by the controller calling `POST /v1/{automation_id}/dispatch`.

A dispatch the service answers with 200/201 has been *accepted*, not started. The
controller reads the run status in the body and only counts `PENDING` or `RUNNING`
as dispatched; anything else is a refusal and is reported, never returned as
success. The service says why it refused in `status_detail`:

| `status_detail` | Controller |
| --- | --- |
| `kind = daily_sandbox_limit` | stop immediately, naming the quota — the org cannot start another sandbox until the window resets, so a second request only earns the same refusal |
| `transient = false` | stop, naming the kind; the service has said retrying will not help |
| `transient = true`, or no detail | retry, up to `MAX_DISPATCH_ATTEMPTS` (3), then raise naming the last reason |

The request itself can fail before any of that, and the two kinds are not alike:

| Failure | Error | Controller |
| --- | --- | --- |
| DNS, TCP, TLS, timeout | `TransportError` | retry — the service decided nothing |
| HTTP 5xx | `HttpError(status)` | retry — the service failed, it may clear |
| HTTP 4xx | `HttpError(status)` | stop at once — the request is wrong or not allowed, and the answer will not change |

`HttpError` keeps `status` and `detail`, and the error raised when the budget runs out is
the same type carrying the same status, so the reason survives to the run's callback.

Nothing polls: each attempt is a single request, and the chain either hands over or stops.

Stopping is the default: the loop continues only on `OUTCOME: progress` with a
verified pushed commit. `blocked`, `complete`, an unverifiable report, or an
exception all stop the chain and leave the automation ready to be dispatched again
by hand.

## 4. The agent's report

The prompt requires the agent to end its final message with four lines:

```
OUTCOME: progress|blocked|complete
NEXT_TASK: <one sentence: the next concrete development task>
SUMMARY: <one line: what you changed and verified>
PR: <pull request URL, or none>
```

`OUTCOME: progress` without a `NEXT_TASK` is rejected, and progress without a new
commit reachable from a remote-tracking ref is a failure: a finished conversation
is not evidence of work.

`OUTCOME: complete` means the whole remaining scope of the application is done.
A report that says `complete` but still names a `NEXT_TASK` is treated as progress,
because finishing one task is not finishing the product.

## 5. Concurrency

Two guards, in order:

1. The service's own run list: another `PENDING`/`RUNNING` run makes this run stand
   down and complete successfully.
2. A lease (`lease_run_id`, `lease_expires_at`, default 45 min) written into the
   state before the conversation starts and released before the successor is
   dispatched. A run that dies mid-flight leaves an expired lease behind, which the
   next run ignores.

Neither guard is a distributed lock. The real serialiser is that only one run of an
automation executes at a time; the guards cover duplicate dispatch and stale state.

## 6. Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `SHEET_SET_PRO_REPOSITORY` | `https://github.com/maddy0508/sheet-set-pro` | repository under development |
| `SHEET_SET_PRO_BRANCH` | `main` | branch cloned on the first run |
| `SHEET_SET_PRO_STATE_BRANCH` | `automation/state` | durable state branch |
| `SHEET_SET_PRO_DEVELOPMENT_BRANCH` | `openhands/autonomous-dev` | branch the agent commits to |
| `SHEET_SET_PRO_CONVERSATION_BUDGET_SECONDS` | `1500` | wall-clock budget for one turn |
| `SHEET_SET_PRO_LEASE_SECONDS` | `2700` | lease length |

Supplied by the dispatcher: `OPENHANDS_API_KEY`, `AUTOMATION_API_URL`,
`AUTOMATION_RUN_ID`, `AUTOMATION_CALLBACK_URL`, `AUTOMATION_EVENT_PAYLOAD`,
`OPENHANDS_CLOUD_API_URL`, `SANDBOX_ID`.

## 7. Automation Service API used

All under `{AUTOMATION_API_URL}/v1`:

- `GET /{automation_id}/runs?limit=20` — duplicate-run guard
- `POST /{automation_id}/dispatch` — self-dispatch
- `POST {AUTOMATION_CALLBACK_URL}` — the run's single terminal callback

## 8. Verification

```bash
cd automation/openhands-sheet-set-pro-controller
python3 -m unittest discover -s tests -v
```

The suite covers report parsing, state round-trips, lease expiry, repository
identity, the no-reclone rule, conversation create-versus-attach, the refusal to
replace a lost conversation, progress verification, and the orchestration paths
(dispatch, stop, duplicate run, failure).

## 9. Known limitations

- **Conversation lifetime is tied to the sandbox.** Cloud sandboxes are eventually
  reclaimed; when that happens the controller stops with an explicit error instead
  of silently starting a new conversation. Re-provisioning is a deliberate,
  reported action.
- **A run that dies before publishing state** leaves its sandbox behind. The next
  run creates a fresh one and the state points at the new sandbox; the orphan is
  visible in the Cloud sandbox list.
- **The trigger is a placeholder.** The service cannot store an automation without
  a trigger, so the automation carries an event trigger for a source that is never
  posted to. Runs are dispatch-driven only.
- **The 30-minute automation timeout bounds one turn.** The conversation budget
  (25 min) leaves room for setup, verification, state publishing and dispatch.
