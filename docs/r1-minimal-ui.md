# R1-A minimal DSH New Session surface

The P2G bundle is prepared at version `0.0.1`. Its npm manifest points DSH to
`cordis.patch.yml`, which mounts the plugin with the exported Cordis
`Config` schema. Loading and re-enabling register the service without starting
a peer. Using the connection starts an owned peer or opens an authenticated
attached link. Disposing the plugin removes its registrations, closes stores,
and reaps an owned child or detaches the shared link. The user-selected replica
directory is retained on disable or removal.

## Configuration

| Setting | Behavior |
| --- | --- |
| `transport` | Defaults to `stdio` and the packaged Android R0 probe. Select `gateway` for New Session. |
| `gatewayMode` | Defaults to `owned`. This mode uses `gatewayCommand`, `gatewayArgs`, `cwd`, and `env` for the separately supplied Gateway bridge executable. `attached` needs a host-supplied authenticated `GatewayAttach` and detaches on disposal. |
| `identity`, `capabilities` | Gateway endpoint identity and Hello capabilities. Identity metadata is supplied by a trusted local bridge or attachment. |
| `replicaPath` | A dedicated local directory for the confirmed replica and verified detail cache. Omitting it selects an in-memory replica. |
| `device` | The one configured Gateway target and its explicit workspace IDs, display labels, exposure modes, and profile ceilings. The Gateway and executor are authoritative for routing and access. |
| `workspaceExposure` | Executor-side policy with explicit workspace IDs and absolute local directories. The default is Workspace Whitelist and an empty directory set. |
| `permissionPresets` | Named `roverire.agent-profile.v1` profiles. The default `read-only` preset requests DSH, no workspace writes, no network, and `approval_policy: never`. |
| `ceiling` | A configured workspace rule can specify `software`, `workspaceWrite`, and `network`. Defaults are DSH, no writes, and no network. |

Example values for the plugin's `config` block:

```yaml
transport: gateway
gatewayMode: owned
gatewayCommand: gateway-bridge
gatewayArgs: [--config, gateway.json]
replicaPath: /path/to/rovewire-replica
device:
  id: lab-peer
  label: Lab device
  workspaces:
    - id: lab
      label: Lab workspace
```

The requester catalog describes preconfigured grants. The executor still checks
workspace access and validates the chosen Profile. The executor adapter calls
`authorizeWorkspace()` with an approved host policy to resolve an explicitly
selected directory and verify that the runtime can enforce the complete policy,
including shell commands, child processes, symlinks, and external tools. Full
Access requires an explicit warning and affirmative confirmation on each
requester creation and executor authorization. Its workspace ID still selects
an explicit working directory. No Full Access or sandbox enforcement claim is
made from directory configuration alone.

## New Session and Conversation

`createRovewirePlugin({ connect, attach })` supports composition with an
explicit host adapter. In Gateway mode, `RovewireConnectHost` registers the
**Rovewire Connect** navigation entry and receives the New Session model.
It renders a configured device, workspace and preset selection before enabling
**New Session**. The host adapter displays the provided Full Access warning
before returning a consent result. It can render the Conversation with
`RemoteConversation.read()`, refresh with `refresh()` after a submission and
while its view is open, and repeat a pull when the reported watermark is above
the confirmed cursor.

Creating a Session makes only the frozen `create_session` call. Each instruction
uses the frozen `submit_turn` call with a fresh Request ID and the new Session ID.
The composer remains locked while a submission is in progress, its reply is
unresolved, or the confirmed state is nonterminal. A lost reply is recovered
with `lookup` using the original Request ID during the active view. A queued
receipt is visible as a nonterminal state. There is no local turn scheduler.

Remote turns follow the approved interactive-session design in the Rovewire
`docs/design/dsh2pi-interaction-and-streaming.md` note. Pressing Send appends a
provisional user row immediately and enters the running state; the view renders
thinking status, text deltas, and tool state from the transient live channel
instead of refreshing only after the turn settles. The provisional row is
replaced by the durable `user_input` and final cursors, and a rejected
submission removes it and restores the draft. Attachments travel on the
Gateway's separate verified channel and block the turn until ready; the remote
`/` and `@` panels load commands and file/session candidates from the Pi host and
submit them as ordered structured segments. This surface is approved design, not
implemented.

The Conversation model projects confirmed input, publishable reasoning, Agent
output, Task/Attempt/Step states, and generic tool and artifact rows. Optional
host events can be omitted while the cursor advances. Unsupported canonical
row content is shown as unavailable. Tool summaries are bounded to 1 KiB
and supplied as plain text. Expanding a confirmed row resolves its reference
inside that Session and calls `SessionReplica.detail()`. The frozen wire
carries a string reference and the Core verifies its stored digest on each
fetch. The Replica computes and stores SHA-256 with the fetched content and
verifies that hash on subsequent reads. Opening the Conversation or reading its
confirmed prefix does not fetch details. A verified detail is readable offline.
An uncached detail requests reconnection.

The executor-side host adapter binds `RemoteLifecycleGate` only from trusted
remote admission metadata. A lifecycle notification needs both its Rovewire
Request ID and its matching Session ID before the projection/ingress callback
runs. Binding disposal removes that correlation. The host preserves its
ordinary local listener and composer flow, which never invoke the callback
through this gate.

The bundled entry point exposes the connection service without mounting an
unconfirmed DSH UI or executor hook. See [host interface requests](host-interface-requests.md)
for the remaining host integration surfaces and their reproductions.

## Gateway stopped state

The right column distinguishes two independent layers instead of one "offline"
flag. `/state` and `/check-status` return
`{ gateway: 'stopped' | 'ready', pi: 'connected' | 'unavailable' | 'disabled',
command, canStart }`. A stopped Gateway renders only the explanation text and
the two actions **启动** and **查看状态**; no device, session, or action list is
rendered from a previous run. **查看状态** is a read-only registry or control
endpoint check: it never calls `GatewayTransport.connect()` and never spawns a
process. **启动** targets the same configured `gatewayCommand` entry point as the
packaged install. A browser surface has no local execution authority, so it
receives `{ canStart: false, command }` and shows the full command for copying;
it never sends a shell string to be executed. When the Gateway is ready but the
Pi adapter is not attached, the panel shows the layer explicitly, for example
"Gateway 已就绪 · Pi 适配器未连接" instead of "offline".

Because a stopped Gateway has no live link, `/state` answers from the status
registry alone. The optional `gatewayStatusPath` config points at the registry
file; its PID is validated so a stale lock reads as stopped.
