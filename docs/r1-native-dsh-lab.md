# Native DSH right-sidebar lab

The lab targets `@deepseek-ai/dsh@0.2.2-rc.3`. It uses an isolated Web
composition, the production Rovewire Gateway and Replica clients, and an
in-process simulated Gateway. The middle conversation remains a DSH-owned
Session. The right-sidebar tab binds its own browser-only Conversation to
one new Rovewire Session.

## Host extension points

| Surface | Integration |
| --- | --- |
| [Right sidebar](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/sidebar-right) | Register a kind through `ctx.sidebarRightTabs`, add a guide entry, and register the tab body in the keyed `sidebar.right.pane.tab` slot. The foreground Session supplies the right-sidebar docking surface. |
| [Subagent sidebar chat](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/client/ui-subagent/src/client/sidebar-chat) | The built-in precedent mounts the same Conversation factory inside a scoped `SessionProvider`. The lab follows that binding pattern with a Replica-backed reference. |
| [Conversation and Slots](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/conversation) | Render `conversation.content` with `variant: embedded`. Use the host Chat view and native composer. The backing `SessionBinding` exposes a scoped Session lifecycle, a contiguous event source, and a prompt action. |
| [Client modules](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/client-modules) | The local lab package declares a `dsh.client` entry. DSH imports it through the normal browser module graph and activates it after the sidebar and conversation contributions. |

The adapter projects confirmed rows into native `turn/start`, `user/message`,
`step/start`, `assistant/message`, `tool/call`, `tool/result`, `step/end`, and
`turn/end` events. Model messages carry provider and model identifiers.
Tool result messages carry their native source and the same call identifier
as the invocation. The projection is in memory. The host receives only
Rovewire commands through the lab bridge, and the Remote Session creates
no local DSH Session log.

The native generic tool card renders the bounded summary and owns all
disclosure interactions. Within this isolated lab and the pinned RC, the
adapter observes its `aria-expanded` state on the confirmed call row.
The first expansion reads `RemoteConversation.expandDetail()`, which
calls `SessionReplica.detail()`. On success the adapter updates the same
native result node with the verified text and SHA-256 value. Closing and
reopening uses the card's own disclosure state and the already loaded
result. The gateway checks stored content integrity, and the Replica
verifies or computes a digest under the frozen detail contract. The
simulator keeps the model selector out of its composer because it has a
fixed fixture backend.

## Run the isolated qualification

The launcher declares the lab plugin in the isolated profile's
`dsh.profile.bundles` and links `scripts/local-lab` in that profile's
`node_modules`. Its server entry uses the worktree's `dist/index.js`.
On Windows, the Electron-managed profile has its own `.dsh/profiles/desktop`
manifest, patch file, and module directory. Use the isolated Web profile
for this adapter because it needs the disposable Controller overlay.

Build the worktree and its test fixtures in WSL:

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

The default bind address is `127.0.0.1:18471`. The same host process
runs the Gateway simulator. The first browser visit uses the authenticated
DSH startup URL shown in the isolated DSH log. The startup log,
isolated home locator, fixture workspace, and Replica directory are under
`.test-dist/rovewire-lab`. Open the fixture directory as a local DSH
workspace if the main conversation is blank without a workspace. Open the
main Session's right sidebar, choose **Rovewire 对话**, then select the
sample whitelist workspace and read-only preset. Create a remote Session,
send two serial prompts, expand a completed tool card, and verify that
the middle conversation and its draft retain their original identity and
content. DSH applies its own adaptive sidebar presentation on narrow screens.

The rc.3 Web acceptance exercised two serial turns, the native tool
card's collapsed and expanded states, and reopening the verified
result. The foreground DSH draft remained unchanged. The Replica
advanced to cursor 24 and cached the detail only for the expanded call.
This run used the vendor rc.3 Web modules in a disposable WSL-local
runtime copy. The npm-installed runtime on the Windows-mounted filesystem
accepted the Controller overlay but did not reach readiness in the
bounded startup check. The launcher can use a disposable Linux-side copy
by reading its absolute directory from the ignored
`.test-dist/rovewire-lab/runtime-alt.path` file. In a WSL shell,
`ROVEWIRE_DSH_RUNTIME` takes precedence over that file.

## Configure or customize the fixture

- Change the target label and sample workspace display label in
  `scripts/local-lab/host.mjs`. The workspace ID must agree with the
  simulator's explicit workspace exposure. The test profile uses the
  read-only preset, no network, and the fixture directory only.
- Change the fixture inventory or timing in `scripts/local-lab/gateway.mjs`.
  Keep tools simulated. Choose the production plugin's
  `gatewayMode`, `replicaPath`, and `permissionPresets` as documented in
  [R1-A minimal UI](r1-minimal-ui.md).
- Customize the native appearance through the isolated DSH profile's
  supported theme settings. Keep integration-specific labels and the
  fixed-backend model-control rule inside the Rovewire tab.

## Remaining host limits

The lab covers one new remote Session per tab and serial text prompts.
The fixture emits a single tool invocation per turn with a text detail.
Reloading the browser starts a new tab binding, and the lab offers no
remote Session discovery or restoration.

The published RC's Controller only recognizes Session bindings it owns.
The launcher applies a version-pinned external binding registration to a
disposable Web runtime copy. The vendor Desktop `desktop` profile is
managed by Electron. The production bundle still needs a supported way
to register an external presentation Session and a stable tool disclosure
callback. The RC lab observes the tool card's accessibility state within the
Rovewire tab. The Windows Electron application and real cross-device Gateway
remain outside this verification. See [host interface requests](host-interface-requests.md).
