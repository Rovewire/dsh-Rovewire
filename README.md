# dsh-Rovewire

First-party DSH Mobile plugin (`@rovewire-labs/dsh-rovewire`) for [Rovewire](https://github.com/Rovewire/Rovewire).

## Which path to use

| Path | Setup and current coverage |
| --- | --- |
| R0 project tests | The default transport is `stdio`. The Android development path uses the native `x86_64` relay probe and `adb reverse`. See [the R0 probe guide](docs/r0-probe-bridge.md). |
| R1-A remote New Session | Select `transport: gateway`. Owned mode needs a separately supplied Gateway bridge; attached mode needs an authenticated host attachment. [GatewayTransport](docs/r1-gateway-transport.md), the persistent Session Replica, and the three-column UI are on main. See [configuration](docs/r1-minimal-ui.md#configuration) and the [isolated DSH rc.3 Web lab](docs/r1-native-dsh-lab.md). |

The Web lab uses a simulated Gateway. It does not qualify the real Electron Desktop application, the user's real `desktop` profile, or a real cross-device Gateway. See the [verification split](docs/r1-native-dsh-lab.md#verification-split). For actual npm availability, see the [release status](NPM_RELEASE_NOTES.md).

## R0 connection and receipt APIs

| Module | Responsibility |
| --- | --- |
| `src/transport.ts` | `ConnectionTransport` abstraction and `StdioNdjsonTransport`, a long-lived stdin/stdout NDJSON channel to a peer process |
| `src/client.ts` | `PeerClient` semantics on top of a transport: negotiation, submit, receipt lookup, cursor resume, artifact transfer, cancel, recovery |
| `src/receipts.ts` | Canonical v1 lookup-receipt decoding and rejection rules |
| `src/storage.ts` | Request bindings in the DSH Cordis KV surface, with atomic-file and in-memory adapters |
| `src/bridge.ts` | Adapter that spawns the packaged native relay probe against a worker behind `adb reverse` |
| `src/index.ts` | Cordis entry (`apply`, `ctx.rovewire`) with fiber-scoped teardown |

The six operations — `negotiate`, `submit`, `lookupReceipt`, `resumeEvents`, `fetchArtifact`, `cancel` — are declared on both `ConnectionTransport` (wire frames) and `PeerClient` (decoded, validated semantics).

## NDJSON peer contract v1

One JSON object per line, UTF-8, `\n`-terminated. Requests go to the peer's stdin; responses and events come back on stdout; stderr is diagnostics only and is never parsed. Frames are limited to 1 MiB; blank lines are ignored; a malformed line is discarded (and fails the call whose `id` it claimed, when recoverable).

```text
host -> peer  {"type":"request","id":"f1","op":"negotiate","body":{...}}
peer -> host  {"type":"response","id":"f1","ok":true,"body":{...}}
peer -> host  {"type":"response","id":"f1","ok":false,"error":{"code":"...","message":"..."}}
peer -> host  {"type":"event","id":"f2","seq":1,"cursor":"c1","name":"progress","data":{...}}
peer -> host  {"type":"stream_end","id":"f2","reason":"complete","cursor":"c5"}
```

| `op` | Request body | Successful body |
| --- | --- | --- |
| `negotiate` | `{protocol, versions[], capabilities[]}` | `{protocol, version, capabilities[], requesterId}` |
| `submit` | `{requestId, workerId, inputDigest, capability, payload?}` | `{requestId, taskId, cursor}` |
| `lookup_receipt` | `{requestId, workerId}` | `{receipt}` — the canonical `id=\nreceipt=` text |
| `resume_events` | `{requestId, cursor?}` | ack `{accepted, cursor}`, then `event` frames, then `stream_end` |
| `fetch_artifact` | `{requestId, artifactId, offset, digest}` | `{offset, length, totalBytes, sha256, chunkDigest, chunkBase64}` |
| `cancel` | `{requestId, reason?}` | `{requestId, accepted, state}` |

Identities are lowercase hex: `requestId` is 32 characters, `workerId`, `inputDigest`, artifact `sha256`, and `requesterId` are 64 characters, and `taskId` is a lowercase UUID.

One process serves the whole session. If it exits, every pending call fails with `transport_disconnected` and the transport refuses further work until it is replaced — a dead pipe is never silently reused.

## Receipts

A lookup reply is two lines, optionally followed by one newline:

```text
id=<requester id>
receipt=<receipt value>
```

The value is `not_found`, or `<taskId> running`, `<taskId> outcome_unknown`, `<taskId> dispatch_denied`, or `<taskId> <signed 32-bit exit code>`. Everything else is rejected, including leading zeros, `-0`, `+1`, out-of-range or non-integer codes, uppercase identities, doubled or trailing spaces, trailing tokens, extra lines, and a reply addressed to a different requester. The canonical vectors live in `tests/fixtures/lookup-receipts-v1.json` and are exercised in full.

Receipt recovery preserves the numeric exit status. Codes `125` and `-9` are compatible with cancellation, but the receipt alone gives no cause. The client records a terminal cancellation acknowledgement separately from an accepted request to begin cancelling.

Recovery never resubmits. A `receipt=not_found` result normally leaves the binding in `state: unknown` because the task may have run without leaving a receipt. If the worker explicitly confirmed `cancelled_before_acceptance`, no task was created. The client keeps the binding cancelled and returns the original lookup result. Starting a new request requires a new `requestId`.

## Local state

Bindings live in table `requests` of the `rovewire_connection` domain (version 1, no global slot):

```json
{
  "requestId": "32 lowercase hex",
  "workerId": "64 lowercase hex",
  "inputDigest": "64 lowercase hex",
  "state": "pending | running | exited | cancelled | failed | unknown",
  "cursor": "optional resume cursor",
  "cancellation": { "requested": true, "requestedAt": 0, "acknowledged": false },
  "artifacts": [{ "artifactId": "report", "offset": 0, "digest": "64 hex", "totalBytes": 100 }]
}
```

A `submit` persists the binding as `pending` before the peer is asked, so a host that dies mid-submit still knows the original `requestId` and can recover its receipt after restart. Records are validated on read; a malformed row fails locally and is never used to contact a peer.

The Cordis KV adapter targets the real DSH Mobile host: `storage.backend.get('json')` throws `StorageError('backend-not-found')` for an unknown backend and `kv.open(descriptor)` allows exactly one live handle per unit name. Both conditions surface as `StorageError` codes (`store_unavailable`) rather than host errors, and disposing the plugin closes the handle so a reload can open it again.

## R0 usage

```ts
import { RovewirePlugin } from '@rovewire-labs/dsh-rovewire';

export const plugins = [
  {
    // Replace with the deployed peer executable for the target host.
    plugin: RovewirePlugin,
    config: { command: '/path/to/peer', args: [], capabilities: ['lookup_receipt', 'resume_events', 'fetch_artifact'] },
  },
];
```

The plugin registers a `ctx.rovewire` service exposing `client` (a `PeerClient`). Nothing is spawned until the first peer call; disposing the fiber terminates the child process, waits for it to exit, and closes the storage handle.

On Android, `createRelayProbeTransport({ relay: '127.0.0.1:19301' })` spawns the packaged `bin/relay-probe` instead of a bare peer. Build, packaging, and `adb reverse` steps are in [docs/r0-probe-bridge.md](docs/r0-probe-bridge.md).

Configuration: `command` (defaults to the packaged Android x86_64 probe), `args`, `cwd`, `env`, `storage` (`auto` | `memory` | `file` | `cordis-kv`), `storagePath`, `backendName`, `requesterId`, `requestTimeoutMs`, `capabilities`. `auto` prefers the host KV backend, then `storagePath`, then memory.

## Scripts

- `npm run typecheck` — Run TypeScript type checking across `src/` and `tests/`
- `npm run license:check` — Check `package-lock.json` licenses against the repository allowlist
- `npm test` — Compile and execute tests with `node --test`
- `npm run build` — Emit ES modules and declarations into `dist/`
- `npm run clean` — Remove `dist/` and `.test-dist/`
- `npm pack --dry-run` — Inspect the candidate tarball from Linux or WSL after building the JavaScript and Android probe

## Related Repositories

- [Rovewire/Rovewire](https://github.com/Rovewire/Rovewire) — Core protocol, experiments, and runtime
- [Rovewire/Rovewire-plan](https://github.com/Rovewire/Rovewire-plan) — Product roadmap, DSH Mobile integration plan, and joint acceptance criteria

## Documentation

- [R0 probe bridge](docs/r0-probe-bridge.md) — Native relay probe, packaging conventions, and the Android E2E harness
- [R1 transport and Replica](docs/r1-gateway-transport.md) — Native API, persistent replay, and recovery
- [R1 New Session configuration](docs/r1-minimal-ui.md) and [three-column Web lab](docs/r1-native-dsh-lab.md) — Host wiring and verification limits
- [CONTRIBUTING.md](CONTRIBUTING.md) — Development workflow, branching, Conventional Commits, and DCO sign-off
- [RELEASING.md](RELEASING.md) — npm Organization bootstrap, OIDC Trusted Publishing, and Staged Publishing + 2FA workflow
- [NPM_RELEASE_NOTES.md](NPM_RELEASE_NOTES.md) — Current setup status, pending bootstrap steps, and release pitfalls checklist

## License

Licensed under the [Apache License 2.0](LICENSE).

## Remote Pi composer

For an open writable Pi session, type a leading slash and choose a Pi command
from the native composer menu. Add arguments and send to invoke it in Pi.
Type @ to select a workspace file or another conversation in the same Pi
workspace. The composer retains the selected identity as a reference chip
and Pi resolves the source contents at send time.

## Experimental session revision 2

Enable `hostSessionR2` only on a Gateway transport. The option defaults to false. Enable the corresponding legacy session option to allow a negotiated legacy reader at initial connection. A route change after selection requires reopening the client. The recent-window panel renders committed history, provisional blocks and unavailable records. Its reads do not acknowledge a durable replica. Advanced operations exposed by the transport have separate UI coverage.

The executor needs a matching Gateway with the DSH bridge enabled. The local host uses the authenticated endpoint and session workspace. Model catalog access and message-anchored forks require a creation grant. The DSH model selector can also persist a host default, so session-only selection is unavailable. Prompt queue admission does not imply completion. DSH exposes a partial text queue of user RPC items. Edit, remove or steer with the latest queue revision. The upstream mutation API lacks a transactional revision check. Reload after conflicts and reconcile unknown outcomes. The experimental panel API accepts `queueUpdate`, `command`, `compact` and an explicit submit mode with optional `attemptId` on supported bindings. These actions require the original submission scope and a request ID.

The optional Gateway `ROVEWIRE_R2_CONTROL_GRANTS` setting grants named actions for one exact peer, host and workspace. Leave unset by default. The binding determines the `features` returned by panel open. Explicit `controls` and `interactions` actions read the corresponding session projections using the current submission scope. Only request interactions while able to answer them. This takes a short exclusive lease in DSH. Submit `type="control"` with `sessionId`, `submissionScope`, an advertised `operation`, its typed `input` and the same `requestId` across retries. Supported controls cover archive, clone, retry, interaction response, agents, jobs, plan updates and Pi statistics. Cancellation uses `type="cancel"` with `attemptId`. The panel API does not add a visual widget for every action.

Run `npm run typecheck`, `npm test` and `npm run build`. Build the owned fixture from the matching runtime revision. Set `ROVEWIRE_PI_HOST_GATEWAY_TARGET` to the binary directory. For the paired Pi test set `PI_ROVEWIRE_DIR` to the built Pi checkout and `ROVEWIRE_R2_E2E=1`. Set `ROVEWIRE_R2_PI_DIST` to a second Pi distribution directory to test its CLI and public entry together. For the DSH stream controller test set `ROVEWIRE_TEST_DSH_CONTROLLER` to the installed controller's `lib/types` directory. Run `node --test --test-name-pattern "R2 paired" .test-dist/tests/pi-host-e2e.test.js`. Also run `node --test .test-dist/tests/dsh-native-controls.test.js`. These tests load installed Cordis, Session and controller implementations. Paired tests use isolated state, synthetic DSH storage and agent effects, and a local Pi model fixture.
