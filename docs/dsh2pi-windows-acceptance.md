# dsh2pi Windows acceptance checklist

Status: **requester-side host-session implementation complete; the real Windows
DSH Web UI now renders and drives host sessions against a host-serving lab
gateway in all three modes (enabled / continue-only / disabled), and the
composer-seat fix still holds. The real-Pi end-to-end rows still need the Rust
Gateway to implement `host_session_v1` over QUIC from WSL (see section 8) — the
lab gateway is an in-process scripted host adapter, not the Rust Gateway.**

This checklist covers the DSH side of `dsh2pi`. The requester now implements the
approved optional `host_session_v1` capability on the requester side; it still
does not implement, imply, or claim the Gateway/Core/adaptor side. See
`docs/design/dsh2pi-host-session-wiring.md` (frozen contract) for the wire shape
and `src/host-session.ts` for the requester state machine.

## 0. Requester implementation (this round)

- `src/gateway-wire.ts` adds a `host_session_v1` optional capability constant,
  the `session_busy`/`outcome_unknown` error codes, and strict parsers for the
  six gated replies.
- `src/gateway-transport.ts` offers `host_session_v1` as an **optional** Hello
  name only when configured (`hostSessions`), gates every `host_*` call on the
  negotiated selection, and adds `hostDescribe`, `hostCatalog`, `hostBind`,
  `hostCreateSession`, `hostLive`, `hostCancel`. `create_session` is never used
  to reach a native host.
- `src/host-session.ts` adds `HostSessionRequester` (discovery, catalog, bind
  with bounded import, create) and `HostConversation` (durable replica plus an
  attempt-scoped live overlay). Distinct `HostUiStatus` kinds cover capability
  absent, zero hosts, disabled host, unsupported operation, grant denied,
  session busy, and `outcome_unknown`.
- `tests/host-session.test.ts` (19 tests) drives the **real** `GatewayTransport`
  and `SessionReplica` against `tests/support/scripted-host-gateway.ts`, a
  scripted Gateway that speaks the same wire contract.

`npm test` reports `tests 215`, `pass 210`, `fail 0`, `skipped 5` (the five
skips are the POSIX-signal and Rust-owned Gateway process tests that need
Linux/WSL and `ROVEWIRE_RUN_OWNED_E2E=1`).

## 1. Fixed inputs and isolation boundary

| Item | Value |
| --- | --- |
| Requester repository | `dsh-Rovewire` |
| Worktree | `.worktrees/dsh2pi-dsh-requester` |
| Branch | `feat/dsh2pi-pi-host-requester` |
| Base | `origin/main@08a6037` |
| DSH target | `@deepseek-ai/dsh@0.2.2-rc.3` |
| DSH surface | isolated Web composition (`rovewire-lab` profile) |
| Gateway | scripted in-process `LabGateway` over the frozen Native API |
| State root | `<worktree>/.test-dist/rovewire-lab/windows` |
| Web port | `127.0.0.1:18472` (the WSL lab uses 18471) |

The launcher refuses a state directory outside `.test-dist`, refuses the user
DSH home (`%USERPROFILE%\.dsh`), and sets `DSH_HOME` only for the child process.
It never launches the Electron `desktop` profile and never reads the user's DSH
sessions, settings, extensions, or credentials. The fixture uses only synthetic
data and never reads a real Pi agent/session directory.

## 2. Build and baseline regression

Run from the worktree root:

```powershell
npm ci
npm test
```

Baseline on this branch before the requester changes:

- `tests 184`, `pass 179`, `fail 0`, `skipped 5`.
- The five skips are the POSIX-signal test and the four Rust-owned Gateway
  process tests, which require Linux/WSL and `ROVEWIRE_RUN_OWNED_E2E=1`.
- No dsh2dsh regression failed.

After adding the test-only fixture, a full `npm test` reports `tests 196`
(184 baseline + 12 fixture), `fail 0`.

Run the existing dsh2dsh UI/requester suites and the new test-only fixture
explicitly after `npm test`:

```powershell
node --test .test-dist/tests/minimal-ui.test.js .test-dist/tests/dsh-requester.test.js
node --test .test-dist/tests/host-session-fixture.test.js
```

Expected local results:

- `minimal-ui` + `dsh-requester`: pass, including the native Conversation
  three-column path, lost-reply recovery, same-text independent submissions,
  and the lifecycle gate.
- `host-session-fixture`: 12 pass. The fixture proves workspace grouping, a
  unique history marker, two messages in one session, authorized vs denied
  create, slow text/tool visible before settle, reconnect with one final text
  and one tool result, detail authorization, lost receipt by same ID without
  re-execution, same text twice as two submissions, busy no double-write,
  explicit unsupported cancel, unpaired/revoked/disabled zero execution, and
  unavailable/unsupported host failing closed instead of returning an empty
  catalog.

## 3. Isolated Windows launcher

The launcher is `scripts/windows-acceptance/run.ps1`. It prepares the runtime
only inside the ignored `.test-dist` tree.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-acceptance\run.ps1 -Action Prepare
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-acceptance\run.ps1 -Action Start
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-acceptance\run.ps1 -Action Status
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-acceptance\run.ps1 -Action Stop
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-acceptance\run.ps1 -Action Regression
```

`Prepare` installs the pinned DSH package if absent, applies
`scripts/local-lab/prepare-native-host.mjs` to the disposable runtime copy, builds
`dist/`, compiles `.test-dist/`, writes a disposable `rovewire-lab` profile, and
junctions `scripts/local-lab` into that profile. `Start` launches the DSH Web
composition with `DSH_HOME` pointing at the disposable profile and waits for
`/rovewire-connect/health`.

The scripted Gateway is the existing `LabGateway` in
`scripts/local-lab/gateway.mjs`; in host mode it also answers the six gated
`host_*` operations from a JSON scenario and renders through the production
`RemoteUiBridge`, `RovewireConnect`, `SessionReplica`, and native Conversation
projection. The default (no scenario) path answers only the frozen Native API.
The lab's host adapter is scripted in-process; it is **not** the Rust Gateway.

### Real Windows run status

**PASS (local-only path).** The pinned runtime install completed
(`@deepseek-ai/dsh@0.2.2-rc.3`, 668 packages, ~1.3 GB, verified `0.2.2-rc.3`
inside `lib/bin.js`; package manager reports `added 668 packages`). `-Action
Prepare` applied the overlay, built `dist/`, compiled `.test-dist/`, and wrote
the disposable `rovewire-lab` profile. `-Action Start` launched the DSH Web
composition and `/rovewire-connect/health` returned
`{"ready":true,"route":"/rovewire-connect"}`.

Verified in the live, authenticated isolated UI (all local-only rows):

- left footer `Rovewire Connect` opens the right `Rovewire` tab with `设备` /
  `工作空间` tabs, gear, `+ 新建会话`, and refresh;
- device `本机模拟设备`, workspace `示例工作区 · 白名单`;
- `+ 新建会话` creates a remote session showing `New remote session [Remote]`
  in the middle column with the native Conversation and a remote composer;
- two serial prompts (`first Windows acceptance prompt`, `second Windows
  acceptance prompt`) both settle (`已完成`, `2 轮 4 步`), with the final texts
  visible and exactly two user / two agent rows in the replica;
- expanding the native step shows the tool card `workspace_inventory · inspect`
  with authorized detail input `{"operation":"inspect"}` and output `3 entries …
  {"source":"local simulation","entries":["README.md","fixtures/","src/"]}`;
- the remote composer has no model selector (only `标准模式`), as expected;
- after a full page reload the catalog persists the session title and `#24`,
  the right panel remains, and re-opening the session shows both prompts and
  both final texts exactly once (`confirmedCursor` stays `24`, two completed
  tasks, two `user_input` at cursors 1/13, two `agent_output` at cursors
  10/22 — no duplicates).

The replica cursor and event counts above are the reconnect no-duplicate
evidence. Every host-session row in section 4 remains **PENDING WIRE**: this pass
covers only the existing scripted `LabGateway` path and proves nothing about the
unapproved Pi host-session wire.

### Regression re-run after the host-session requester (2026-12-08)

`dist/` was rebuilt from the branch that adds the host-session requester, then
the isolated lab was restarted (`-Action Prepare`, `-Action Start`) and the
composer-seat regression was run against the live authenticated UI with
`PLAYWRIGHT_MODULE` pointing at the local Playwright install:

```powershell
$env:PLAYWRIGHT_MODULE="C:\Users\<user>\AppData\Roaming\npm\node_modules\@playwright\mcp\node_modules\playwright"
node scripts/windows-acceptance/composer-seat.test.mjs
```

Result: **PASS in fixed mode**, all 8 assertions green. Composer bottom tracks
the pane bottom at `delta=0` both collapsed and expanded; `position=sticky`;
transcript `scrollHeight` grows 574→774 while `clientHeight` stays 464 and the
composer does not move or overlap the last message. Evidence:
`.test-dist/rovewire-lab/windows/evidence/composer-seat-fixed-2026-12-08T10-22-34-051Z.{png,json}`.

This confirms the composer-seat fix does not regress and the existing
local-only UI still loads, opens a session, and expands tool cards. Host
sessions are exercised in the browser separately (section 3.5, below) against a
host-serving lab gateway; the default local path still speaks only the frozen
Native API.

Fallback contract coverage remains available and is unchanged:

- `tests/minimal-ui.test.ts` — mock host plus scripted Gateway, native
  Conversation creation, two serial turns, lazy verified detail, lifecycle gate.
- `tests/three-column.test.ts` / `tests/three-column-model.test.ts` — three-column
  state and local/remote switching.
- `tests/host-session-fixture.test.ts` — the Pi-shaped local fixture above.

No Pi integration is claimed or implied by this Windows run.

## 3.5 Host-session UI acceptance (lab host gateway, 2026-12-08)

This proves the **real Windows DSH Web UI** renders and drives host sessions.
The gateway is the in-process `LabGateway` (`scripts/local-lab/gateway.mjs`),
extended to negotiate `host_session_v1` and answer `host_describe`,
`host_catalog`, `host_bind`, `host_create_session`, `host_live`, and `host_cancel`
from a small JSON scenario. The plugin side is the production
`HostSessionRequester` via `HostSessionRequesterUi` on the `/rovewire-connect`
state/action route. Host mode uses its own replica (`replica-host`) so the lab
can start a clean host transcript without disturbing the DSH replica the
composer-seat regression reopens.

**Not the real Pi end to end.** The Rust Gateway only runs inside WSL; a Windows
browser reaches it over the WSL-published Web UI, never as a Windows-native DSH
daemon talking QUIC. This run is Windows-native DSH Web against a scripted host
adapter, not the Rust Gateway.

### Scenario files and start command

Scenarios live in `scripts/windows-acceptance/scenarios/host-{enabled,continue-only,disabled}.json`.
`run.ps1 -Action Start -Scenario <name|none|path>` copies the scenario into the
lab state, clears `replica-host`, and starts the lab:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-acceptance\run.ps1 -Action Stop
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\windows-acceptance\run.ps1 -Action Start -Scenario enabled
# continue-only | disabled | none (none clears host mode for composer-seat)
```

The scenario seeds a workspace `pi-workspace` with a native session
`pi-session-lab` whose history contains the unique marker
`lab-host-history-unique-7f3a`, plus a `locked-workspace` (`canRead=false`) with
`pi-session-locked` to prove read-authority gating.

### Acceptance script

`scripts/windows-acceptance/host-session.test.mjs` reads the lab's
`scenario.json` mode and asserts the matching contract in headless Chromium:

```powershell
$env:PLAYWRIGHT_MODULE="C:\Users\<user>\AppData\Roaming\npm\node_modules\@playwright\mcp\node_modules\playwright"
node scripts/windows-acceptance/host-session.test.mjs
```

Results: **PASS in enabled**, **PASS in continue-only**, **PASS in disabled**
(all assertions green). Verified browser facts:

- discovery: host sessions are grouped under their workspace (no flat list) and
  no unavailable banner appears when the capability is negotiated;
- the unique history marker renders exactly once in the native Conversation;
- two messages sent through the native composer land in the **same** native
  session (two finals, two tool results, both prompts in one transcript);
- while `busy`, an ephemeral text draft (`正在生成草稿…`) and a `tool_started`
  running row (`正在检查工作区`) are visible in a live strip above the
  transcript; that strip clears the moment the durable final arrives, so the
  draft is replaced by the final and never duplicated;
- after settle: exactly one final and one tool result; after a full page reload:
  still exactly one of each (no duplicate);
- continue-only: the workspace badge shows continue allowed / create denied and
  a create request is refused (`unsupported_capability`), while an existing
  session still opens and runs;
- disabled: `host_session_v1` is not offered and the panel shows
  `data-host-status="unavailable"` with **zero** session rows (never an empty
  list pretending success);
- detail: an authorized opened session returns a digest-verified
  `get_detail` (SHA-256 matches); an unopened/locked session cannot read detail.

### Design note: transient overlay vs durable transcript

The native Conversation is driven from **durable rows only**, so a reload can
never reproduce a draft or running tool. The ephemeral draft and running-tool
rows are rendered by the host UI in a dedicated live strip
(`[data-host-live]`, `[data-host-draft]`, `[data-host-running-tool]`). Pushing
synthetic in-flight assistant turns into the native transcript was rejected: the
pinned native view renders an open step as a generic "thinking" placeholder, so
the draft text never appeared and the transcript showed a spurious "已停止".

### Still unproven (recorded precisely)

- Real Pi end to end over the Rust Gateway (WSL) has not been run; only the
  scripted in-process host adapter is exercised.
- The native tool card's own inline detail expander is deeply nested
  (`已调用工具` process step → inner card) and was not driven in the browser;
  detail authorization is asserted through the same `/rovewire-connect/action`
  route the panel uses (authorized→verified digest; unauthorized→refused), not
  by clicking the nested native expander.
- `host_cancel`/busy double-write and lost-receipt replay are covered by
  `tests/host-session.test.ts`, not in this browser run.

## 4. Native UI acceptance checklist

Legend:

- **LOCAL PASS** — covered by the test-only fixture or existing `npm test`.
- **LOCAL PASS (real Windows)** — verified in the isolated Windows DSH Web UI
  above, on the existing scripted `LabGateway` path only.
- **LOCAL PASS (real Windows lab host)** — verified in the isolated Windows DSH
  Web UI against the host-serving lab gateway in section 3.5; still not the real
  Rust Gateway / real Pi wire.
- **PENDING WIRE** — requires the unapproved host-session wire/Core contract and
  must not be implemented or claimed before coordinator approval.

| # | Check | Expected evidence | Gate | Status |
| --- | --- | --- | --- | --- |
| 1 | Rovewire footer opens the native right column; gear and device/workspace tabs render | Screenshot/log, no local DSH session write | Local only | LOCAL PASS (real Windows) |
| 2 | Existing Pi session appears under its registered workspace, not a flat list | `catalog` grouped by workspace, title from Pi header/first message, no absolute host path | Host-session wire | LOCAL PASS (real Windows lab host) |
| 3 | Unregistered Pi sessions appear only in the opaque `Other conversations` group | Group id `__unregistered`, no path leak | Host-session wire | **PENDING WIRE** |
| 4 | A seeded, unique history marker appears exactly once in the native Conversation | Marker in DSH log + replica, count = 1 | Host-session wire | LOCAL PASS (real Windows lab host) |
| 5 | Open an existing Pi session by native session ID and show history without a new turn | Binding receipt, zero new Pi entries | Host-session wire | LOCAL PASS (real Windows lab host) |
| 6 | Two serial messages are admitted into the same native Pi session | Two request IDs, two tasks, two persisted user/assistant pairs in one JSONL | Host-session wire | LOCAL PASS (real Windows lab host) |
| 7 | Slow text/tool is visible before the turn settles | Running tool row and draft/live hint visible while `busy` is true | Host-session wire | LOCAL PASS (real Windows lab host) |
| 8 | Reconnect shows exactly one final text and one completed tool result | Fresh replica from cursor 0; no duplicate rows; cursor unchanged | Host-session wire | LOCAL PASS (real Windows lab host) |
| 9 | Tool detail is authorized and digest-verified | Detail read only for the readable session; foreign/revoked read denied; SHA-256 matches | Host-session wire | LOCAL PASS (real Windows lab host; native inline expander not driven) |
| 10 | Authorized create succeeds; denied create mutates no workspace or session inventory | One new binding; `grant_denied`; inventory unchanged | Host-session wire | LOCAL PASS (real Windows lab host: continue-only refuses create) |
| 11 | Lost receipt retries the original request ID and executes once | One request ID, one admission, one completed Pi turn | Host-session wire | **PENDING WIRE** (fixture: LOCAL PASS) |
| 12 | The same text sent twice creates two independent submissions | Two request IDs, two task IDs, two executions | Host-session wire | **PENDING WIRE** (fixture: LOCAL PASS) |
| 13 | Busy Pi session does not double-write | Second submit rejected as busy; one user entry, one running attempt | Host-session wire | **PENDING WIRE** (fixture: LOCAL PASS) |
| 14 | Cancel reports documented evidence or explicit unsupported | `abort` success + `agent_settled.aborted`; otherwise `unsupported`, never a false cancel | Host-session wire | **PENDING WIRE** (fixture: LOCAL PASS unsupported path) |
| 15 | Unpaired, revoked, and disabled devices execute zero Pi turns and see no catalog/history/live | Auth failure before adapter work; zero Pi children/turns | Host-session wire | **PENDING WIRE** (fixture: LOCAL PASS) |
| 16 | Private content is absent from history, live, and detail | No system message, absolute path, raw tool args/results, extension/custom payload, or private marker on the wire or in DSH | Host-session wire | **PENDING WIRE** (fixture: LOCAL PASS for marker/filter) |
| 17 | Adapter restart replays without re-running a prompt | Unacknowledged outbox replay only; no second Pi prompt; `outcome_unknown` if receipt cannot be proven | Host-session wire | **PENDING WIRE** |
| 18 | Gateway restart and reconnect preserve the confirmed cursor | `events_after` from the saved cursor; no duplicate or gap | Host-session wire | **PENDING WIRE** |
| 19 | Pi restart keeps the native session ID and history | Reopen by native ID; same session file; no duplicate history import | Host-session wire | **PENDING WIRE** |
| 20 | `outcome_unknown` is never auto-resubmitted | Stored `outcome_unknown`, operator-visible row, zero automatic retries | Host-session wire | **PENDING WIRE** |

Every **PENDING WIRE** row needs coordinator approval of the capability name,
operations, Core binding/import state, busy code, and cancellation evidence
before any production code is added. The local fixture is intentionally
test-only and uses local operation names; it is not a conformance suite for the
proposed wire.

## 5. Composer seat pinned to the bottom of the remote pane

### Symptom

After expanding a tool card (`workspace_inventory · inspect`), the composer/input
box jumps up into the middle of the transcript — later turns render below it —
instead of staying at the bottom of the conversation pane. Reproduced in the
isolated `0.2.2-rc.3` Web UI at `http://127.0.0.1:18472/`.

### Root cause

The native Conversation only applies its active-phase layout under a
`.root[data-phase='active']` (or an embedded body). The two rules that grow the
transcript View Area (`flex: 1 0 auto; min-height: auto`) and pin the composer
(`.composerSeat { position: sticky; bottom: 0; margin-top: auto; z-index: 9 }`)
are descendant selectors of that root. The Rovewire remote pane renders the
`conversation.content` factory directly inside `RemoteConversation`
(`[data-rovewire-native-chat]`) with `variant: 'main'`, so no
`.root`/`.embeddedBody` ancestor exists and **neither rule matches**. The View
Area stays `flex: 1 1 0%; min-height: 0`, its transcript overflows visually past
that box, and the static composer seat is laid out after the constrained View
Area box — mid-pane — while the overflowing transcript continues below it. This
is a real DSH composition bug, not lab-only: `RemoteConversation` bypasses
`ConversationRoot` in both embeddings.

### Fix (lab overlay, version-pinned, scoped)

`scripts/local-lab/client.js` `RemoteConversation` injects a scoped `<style>`
that re-applies exactly those two active-phase rules, keyed to the remote pane,
so the pinned upstream package is untouched:

```css
[data-rovewire-native-chat] [data-conversation-content][data-content-phase="active"] [class*="_viewArea"]{flex:1 0 auto;min-height:auto;}
[data-rovewire-native-chat] [data-conversation-content][data-content-phase="active"] [data-composer-seat]{position:sticky;bottom:0;margin-top:auto;z-index:9;overflow-anchor:none;background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-bg-base) 0%,transparent) 0px,var(--dsw-alias-bg-base) 36px);}
```

The same change is mirrored in the packaged bundle `client.js` (the lab copy must
differ from it only on the module-id line). A `useEffect` guard logs loudly to the
console if the composer seat ever computes to a non-`sticky` position, so a future
pinned build that renames the hashed `_viewArea` class fails visibly instead of
silently regressing.

### Reproduce and verify

Automated headless run against the live lab (no login, disposable profile):

```powershell
PLAYWRIGHT_MODULE="<...>/@playwright/mcp/node_modules/playwright" `
  node scripts/windows-acceptance/composer-seat.test.mjs
# SIMULATE_OLD=1 strips the scoped fix first and asserts the old layout fails.
```

The test opens the `first Windows acceptance prompt` session, expands every
disclosure, rests the transcript at the floor, and asserts the composer bottom
tracks the pane bottom within 2px, stays visible, and does not overlap the last
message. Bounding boxes at 1440×540:

| State | composer top/bottom | pane bottom | Δ (bottom−pane) | scrollHeight/clientHeight |
| --- | --- | --- | --- | --- |
| Old (bug, expanded) | 230 / 358 | 540 | **182** | 646 / 464 |
| Fixed (expanded) | 412 / 540 | 540 | **0** | 774 / 464 |

Evidence (ignored `.test-dist`): `composer-seat-fixed-*.png` / `.json` and
`composer-seat-old-*.png` / `.json` under
`.test-dist/rovewire-lab/windows/evidence/`.

Manual steps: open `http://127.0.0.1:18472/?token=…`, dismiss the **预览版**
preview notice (继续) and the **开始使用** dialog (关闭) — do not log in — click
the `first Windows acceptance prompt` row, then expand `已完成` → `已调用工具` →
`工具调用 · workspace_inventory · inspect`. The composer must stay at the pane
bottom through expansion and after a reload.

## 6. Evidence and sanitization

Store evidence under the ignored state root, never in Git:

```text
.test-dist/rovewire-lab/windows/
  dsh.out.log
  dsh.err.log
  dsh.pid
  runtime/
  dsh-home/
```

Record and redact before sharing:

- plugin commit SHA, branch, and PR URL;
- DSH runtime version/hash and the overlay marker;
- Gateway mode (`scripted LabGateway`) and port;
- the exact `/rovewire-connect/health` response and authenticated startup URL
  (strip query secrets);
- screenshots of the left footer, right panel, middle native Conversation, tool
  card, and composer;
- replica cursor and row counts before/after each reconnect;
- request IDs, task/attempt IDs, and admission counts (no prompts or private
  content unless the test itself is synthetic);
- the pinned runtime install summary (package count/version and `lib/bin.js`
  presence).

Do not copy `%USERPROFILE%\.dsh`, Pi agent/session directories, tokens, or any
real conversation text into the evidence.

## 7. Coordinator decision requested

1. Approve or reject the optional host-session capability name, operations, and
   capability metadata (`docs/design/dsh2pi-wire-change-request.md` in the
   Rovewire repository).
2. Choose the busy error contract and cancellation-evidence rule.
3. Confirm whether history import is Core-owned or adapter-owned.

The Windows-native DSH `0.2.2-rc.3` runtime now installs and reaches
`/rovewire-connect/health`, so the previously requested runtime entry point is no
longer a blocker for the local-only UI pass. The coordinator decisions above were
resolved in `docs/design/dsh2pi-host-session-wiring.md`; the requester now
implements them (section 0).

## 8. What the Gateway/Core side must implement for the real end-to-end

The requester is ready, but the real DSH → Gateway → isolated Pi run cannot pass
until the Gateway/Core implements the approved `host_session_v1` contract:

- advertise `host_session_v1` in the Hello `optional` list only when a validated
  `pi_host` config is present and enabled at start-up (never in `required`);
- implement `host_describe`, `host_catalog`, `host_bind`, `host_create_session`,
  `host_live`, `host_cancel` with the section 3 shapes, mapping the adapter's
  local `open`/`create`/`read`/`live`/`cancel` RPCs;
- add the additive Core binding/import state (store `user_version` 4) and the
  `host_import_entries` dedup index, with a fixed import cut and `stale_cursor`
  after the 15-minute partial-import window;
- return the new typed error `session_busy` on a busy Session (no queueing);
- keep `create_session`, `submit_turn`, `events_after`, `ack_cursor`,
  `get_session_snapshot`, `get_detail`, `lookup` shapes unchanged;
- prove the section 9 acceptance matrix (slow fixture, reconnect, replay,
  `outcome_unknown`) against a real isolated Pi — a scripted fake does not
  substitute for it.

Until that exists, the requester's scripted-Gateway tests are the evidence, and
the Windows Web UI run above is a regression of the existing local-only path
only.
