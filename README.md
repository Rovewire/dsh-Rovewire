# dsh-Rovewire

First-party DSH Mobile plugin (`@rovewire-labs/dsh-rovewire`) for [Rovewire](https://github.com/Rovewire/Rovewire).

> Status: R0 connection layer. The layer is transport-agnostic; the shipped adapter drives the native `x86_64` probe over stdio. R1 replaces the adapter, not the callers.

## What the package provides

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

Recovery never resubmits. When a restarted peer answers `receipt=not_found` for an identity the host still holds, the task may have run without leaving a receipt, so the binding is kept and downgraded to `state: unknown` for the caller to surface. Starting a new request is an explicit decision and needs a new `requestId`.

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

## Usage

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
- `npm test` — Compile and execute tests with `node --test`
- `npm run build` — Emit ES modules and declarations into `dist/`
- `npm run clean` — Remove `dist/` and `.test-dist/`
- `npm pack --dry-run` — Inspect files included in the published npm tarball

## Related Repositories

- [Rovewire/Rovewire](https://github.com/Rovewire/Rovewire) — Core protocol, experiments, and runtime
- [Rovewire/Rovewire-plan](https://github.com/Rovewire/Rovewire-plan) — Product roadmap, DSH Mobile integration plan, and joint acceptance criteria

## Documentation

- [docs/r0-probe-bridge.md](docs/r0-probe-bridge.md) — Native relay probe, packaging conventions, and the Android E2E harness
- [CONTRIBUTING.md](CONTRIBUTING.md) — Development workflow, branching, Conventional Commits, and DCO sign-off
- [RELEASING.md](RELEASING.md) — npm Organization bootstrap, OIDC Trusted Publishing, and Staged Publishing + 2FA workflow
- [NPM_RELEASE_NOTES.md](NPM_RELEASE_NOTES.md) — Current setup status, pending bootstrap steps, and release pitfalls checklist

## License

Licensed under the [Apache License 2.0](LICENSE).
