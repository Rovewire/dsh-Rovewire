# Native DSH three-column lab

The lab targets `@deepseek-ai/dsh@0.2.2-rc.3`. It runs an isolated Web
composition with the production Rovewire Gateway and Replica clients. It uses
an in-process simulated Gateway by default and accepts an optional Rust
`owned` mode. The middle column is a DSH-owned native
Conversation, but its `SessionBinding` is a browser-only presentation of one
Rovewire Session backed by the local Replica. No local DSH Session storage is
written for a remote Session.

## Layout and extension points

| Surface | Integration |
| --- | --- |
| Left sidebar footer | Register a list entry in `sidebar.footer.action` above the host Settings action. Clicking it expands the native right column and opens the Rovewire tab. While a remote `main` panel is active, the same footer entry keeps that panel selected instead. |
| Right column | Register a kind through `ctx.sidebarRightTabs`, a guide entry, and the keyed `sidebar.right.pane.tab` body. The native body is Session-scoped, so it needs one mounted foreground Session. While a remote `main` panel is active, the adapter renders the same panel body as an embedded management column inside that panel, which keeps three visible columns and session switching without a mounted local Session. |
| Middle column | Register a keyed `main` panel with one `session` child slot. The panel renders `SessionProvider` around the native `conversation.content` factory with `variant: main`. The explicit provider binds the remote `SessionBinding`, and the factory keeps the host chat renderer, composer, and tool cards. |
| Composer seats | Shadow `conversation.input.permission` at priority `-1` and drive it from the remote permission projection. Shadow `conversation.input.model` with an unavailable model input and return `null`, so neither the local model selector nor its loading placeholder is shown for a remote Session. |
| Right-column state | `sidebarRightTabs`, `sidebarRight.openTab`, and `layout.selectPanel` are only used through their documented public methods. The panel's own state is plain React state under the tab body. |

The adapter projects confirmed Replica rows into native `turn/start`,
`user/message`, `step/start`, `assistant/message`, `tool/call`,
`tool/result`, `step/end`, and `turn/end` events. Model messages carry
provider and model identifiers. Tool result messages carry their native source
and the same call identifier as the invocation. The host receives only
Rovewire commands through the bridge, and a remote Session creates no local DSH
Session log.

The native generic tool card renders the bounded summary and owns all
disclosure interactions. Within this isolated lab and the pinned RC, the
adapter observes its `aria-expanded` state on the confirmed call row. The
first expansion reads `RemoteConversation.expandDetail()`, which calls
`SessionReplica.detail()` and receives the verified text plus its SHA-256
digest. The Gateway checks stored content integrity, and the Replica verifies
or computes the digest under the frozen detail contract.

The adapter publishes `tool/result` as an append-origin surface event so the
native card can associate the result with the original invocation. After a
successful detail fetch it updates that presentation event's content with the
verified text and SHA-256 digest. The pinned rc.3 card renders the updated
content. A supported disclosure callback would remove the DOM observation
dependency (see the host-interface requests).

## Three-column behavior

1. **Open.** The footer entry `Rovewire Connect` opens the right `Rovewire`
   tab. The tab has `设备` / `工作空间` switch tabs, a `⚙` settings card,
   `+ 新建会话`, refresh, and a device → workspace → session list.
2. **New.** `+ 新建会话` selects a device, authorized workspace, and permission
   preset, then calls `create_session` only. The blank remote native
   Conversation opens in the middle immediately. Full Access selection asks
   for a second explicit confirmation before the request leaves the host.
3. **Open an existing row.** The cached Replica view renders first. The panel
   then calls `events_after` from the saved cursor and inserts only new rows.
   It never requests the full history again.
4. **Switch while remote.** The management column stays inside the remote main
   panel, so another device or Session can be selected without returning to a
   local Conversation first.
5. **Local session.** Clicking any local left-column Session returns the
   native Conversation and removes both composer shadows. The local switch is
   detected through the layout panel snapshot, not only through the Session
   adapter, so a fresh local draft also restores the model placeholder and the
   native permission chip. The remote presentation binding is released, and no
   local DSH Session record or native submit path was touched while remote.
6. **Middle identity.** The custom main panel shows the Session title and one
   compact `Remote` badge. Device, workspace, cursor, and pending state stay
   in the management column.

The panel stores its three-column catalog separately from session documents:
`<replicaPath>/ui/sessions.json` and `<replicaPath>/ui/settings.json`. The
catalog keeps display metadata the frozen Native API does not list; the
Replica remains the source of messages and cursor state.

## Settings card

`⚙` opens an inline card with:

- `gatewayMode` and `replicaPath` fields; both take effect only on the
  next DSH activation, and saving a new `replicaPath` does not rebind the
  running `ReplicaStore` until DSH restarts;
- model settings and the default permission preset for new remote Sessions;
- workspace exposure mode and directory whitelist;
- `+ 添加目录` through the host's `uiWorkspace.pickDirectory()`.

Switching exposure to `unrestricted` (Full Access) requires the warning and a
second explicit confirmation. Adding a directory validates that it is an
absolute existing directory on the host. The pinned Native API has no
`update_profile` operation, so a permission preset chosen for an existing
Core Session is stored only as local presentation metadata and validated
against the device ceiling; it cannot change the already-created Core Session.
This gap is deliberate and documented rather than hidden.

## Run the isolated qualification

The launcher declares the lab plugin in the isolated profile's
`dsh.profile.bundles` and links `scripts/local-lab` in that profile's
`node_modules`. Its server entry uses the worktree's `dist/index.js` and the
client entry is `scripts/local-lab/client.js`. On Windows, the
Electron-managed `desktop` profile is never touched; use the isolated Web
profile because it needs the disposable Controller overlay.

Build the worktree in WSL:

```sh
npm ci
npm run build
./node_modules/.bin/tsc -p tsconfig.test.json
npm install --prefix .test-dist/rovewire-lab/runtime --ignore-scripts --no-audit --no-fund @deepseek-ai/dsh@0.2.2-rc.3
```

Run the lab from Windows PowerShell:

```powershell
& .\scripts\local-lab\run.ps1 -Action Start
& .\scripts\local-lab\run.ps1 -Action Status
& .\scripts\local-lab\run.ps1 -Action Stop
```

To run the Rust mode, build the [owned Gateway bridge](r1-gateway-transport.md)
from WSL and start the isolated profile with the mode flag:

```sh
bash native/owned-gateway/build.sh
bash scripts/local-lab/run.sh serve owned
```

From Windows, use `run.ps1 -Action Start -Mode owned`. Stop either mode with
`run.sh stop` or `run.ps1 -Action Stop` before switching modes. The Rust mode
uses a separate Replica catalog under `replica-owned` and a separate Gateway
state directory under `owned`. Its loopback server is the
`rovewire-gateway-fixture` executable, which adds the upstream
`HostAdapter<FakeHost>` to the same Gateway and NodeCore that the stock CLI
uses. Fake Host produces deterministic transcript rows without invoking a
model or accessing a user workspace.

The lab device exposes a whitelist workspace with two presets: `Read only`
(default) and a lab-only `Full access (lab)` entry. The latter exists so the
permission-slot `ConfirmOverlay` can be exercised in the isolated Web profile;
the production configuration still defaults to `read-only`.

The default bind address is `127.0.0.1:18471`. The host process runs the
simulator in the default mode. In Rust mode it owns the stdio bridge, which
owns the native Gateway subprocess. The first browser visit uses the authenticated DSH
startup URL shown in the isolated DSH log. The startup log, isolated home
locator, fixture workspace, and Replica directory are under
`.test-dist/rovewire-lab`. Open the fixture directory as a local DSH
workspace if the main conversation is blank without a workspace. Then click
**Rovewire Connect** in the left footer, create or select a remote Session,
and verify that the middle column shows the native Conversation with one
compact **Remote** badge.

The simulated rc.3 Web acceptance exercised: footer entry → native right tab, settings
gear with the restart-scoped `replicaPath` hint, new Session → blank native
middle Conversation, existing row → cached view plus incremental
`events_after`, two serial turns, native tool card expansion with a verified
`detail` round-trip, remote composer permission chip, hidden local model
selector, Full Access creation and switch confirmations, and local Session
restore including a fresh local draft. The Replica advanced to cursor 24 for
the fixture conversation. This earlier run verified the detail response.
The later `owned` run also verified the native card's displayed digest.
This run used the vendor rc.3 Web
modules in a disposable WSL-local runtime copy; the npm-installed runtime on
the Windows-mounted filesystem accepted the Controller overlay but did not
reach readiness in the bounded startup check. The launcher can use a
disposable Linux-side copy by reading its absolute directory from the ignored
`.test-dist/rovewire-lab/runtime-alt.path` file. In a WSL shell,
`ROVEWIRE_DSH_RUNTIME` takes precedence over that file.

The `owned` rc.3 Web run opened the right tab from the footer, created a
read-only remote Session in the native middle column, and submitted two
serial prompts. The native tool card expanded a terminal-only HostAdapter
record and displayed its completed status, verified content, and SHA-256
digest. Refresh showed cursor 16 in the catalog, and switching to a new local
draft restored the native model selector. The isolated host, bridge, and
Gateway all exited after stopping the lab, and the Web port was released.

## Verification split

- **Mocked:** `npm test` covers the bridge, Replica, catalog and settings
  persistence, `events_after` catch-up, permission confirmation, and the
  three-column state model (`tests/three-column.test.ts`,
  `tests/three-column-model.test.ts`).
- **Rust-real-owned:** four process tests in `tests/owned-gateway-e2e.test.ts`.
  The stock CLI case checks the executor boundary, and the fixture cases
  exercise the execution APIs and process lifecycle.
- **Isolated Web lab:** the rc.3 simulated and Rust `owned` runs above.
- **Not tested:** the real Electron Desktop application, the user's real
  `desktop` profile, and a real cross-device Gateway.

## Remaining host limits

The lab covers one foreground remote Session per tab and serial text prompts.
The fixture emits a single tool invocation per turn with a text detail.
Reloading the browser starts a new tab binding. Remote Session discovery is
local only: the frozen Native API has no list operation, so the panel reads its
local catalog and Replica. Cross-device session discovery, workspace group
chats, and generic-agent collaboration are deliberately left as extension
seams on the catalog and bridge.

The published RC's Controller only recognizes Session bindings it owns. The
launcher applies a version-pinned external binding registration to a
disposable Web runtime copy; the overlay accepts IDs prefixed
`rovewire-remote-` and resolves them through the patched `sessions` service.
The vendor Desktop `desktop` profile is managed by Electron. The production
bundle still needs a supported way to register an external presentation
Session, a stable tool disclosure callback, and a right-sidebar dock that can
open without a mounted foreground Session. The Windows Electron application
and real cross-device Gateway remain outside this verification. See
[host interface requests](host-interface-requests.md).
