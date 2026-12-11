# R1 Gateway transport and persistent session replica

This document describes the R1 transport stage of the DSH plugin: a Gateway
transport behind the existing `ConnectionTransport` abstraction, the seven
P2B Native API methods it exposes, and the request-side Session replica that
owns event acknowledgement, snapshot installation, detail verification, and
offline reads.

The normative wire contract is the R1-A Native API freeze
(`docs/design/r1-a-native-api-freeze.md`, `669fdec`), which supersedes the
earlier P2B wire document wherever the two differ. Framing and flow control
remain in `docs/design/r1-a-gateway-wire.md`; event acknowledgement still
follows `docs/design/r1-a-ack-snapshot-contract.md`. The replica conformance
source is the P2C client's fixture
(`crates/replica/fixtures/replica-sync-v1.json`), copied verbatim into
`tests/fixtures/replica-sync-v1.json`.

## Modules

| Module | Responsibility |
| --- | --- |
| `src/gateway-wire.ts` | Length-prefixed framing, Hello, Native API envelopes, typed failures, payload validation |
| `src/gateway-transport.ts` | `GatewayTransport`: seven Native API operations, link lifecycle, owned/attached endpoints, `ConnectionTransport` adapter |
| `src/session-replica.ts` | `SessionReplica`, durable/memory stores, pull/ack protocol, snapshot install, detail verification |

Nothing in the plugin talks to Core directly: the replica asks the transport,
and the transport is the only component that knows how bytes reach a Gateway.
That keeps the R0 stdio probe and the R1 Gateway interchangeable wherever a
`ConnectionTransport` is expected.

## Wiring

Owned mode spawns a Gateway process this transport is responsible for:

    new GatewayTransport({
      gatewayCommand: 'gateway-bridge',
      gatewayArgs: ['--config', 'gateway.json'],
      identity: '<64 lowercase hex>',
    })

Attached mode uses an endpoint somebody else owns:

    new GatewayTransport({
      attach: { open: () => openStreamPair(), dispose: () => detach(), identity: '...' },
    })

The plugin uses `gatewayMode` to select the endpoint. See
[R1-A minimal DSH New Session](r1-minimal-ui.md) for the complete configuration
and host adapter contract.

| Key | Meaning |
| --- | --- |
| `transport: 'stdio' \| 'gateway'` | Which wire to use; `stdio` remains the default |
| `gatewayMode` | `owned` (default) or `attached` with an injected `GatewayAttach` |
| `gatewayCommand`, `gatewayArgs` | Gateway bridge command and arguments for `owned` mode |
| `identity` | Authenticated Gateway identity used to address receipts |
| `replicaPath` | Directory for the durable replica; absent means process-local |
| `capabilities` | Overrides the default capability offer |

`ctx.rovewire` gains `gateway` and `replica` in gateway mode; `client` keeps
its six-operation `PeerClient` contract in both modes.

### Owned versus attached disposal

| | Owned | Attached |
| --- | --- | --- |
| Readiness | Length-prefixed address object from the bridge | First Hello exchange |
| `close()` | Closes bridge stdin and waits for exit with a bounded kill fallback. The bridge closes Gateway stdin and reaps its child. | Calls `attach.dispose()` and detaches |
| External process | Spawned and reaped by this transport | Left running by design |
| `pid` | Bridge PID. The native Gateway PID is logged on stderr. | `undefined` |

`disconnect()` closes the current link but leaves the transport reusable:
pending calls fail with `disconnected`, and the next `connect()` starts a fresh
link after the old owned process exits. Core continues admitted work during
Gateway shutdown and persists the result for `lookup`. The bridge allows five
seconds for graceful shutdown before it kills and reaps the Gateway. The
transport's outer shutdown grace is 7.5 seconds by default. A forced process
stop can interrupt execution, so recover the request with the same key and
database after restart.

### Native Iroh bridge

`native/owned-gateway/build.sh` fetches Rovewire's `main` branch, prints the
resolved commit, and builds three Linux/WSL executables in
`.test-dist/rust-gateway-target`. Set `ROVEWIRE_OWNED_BRANCH` for another
branch or `ROVEWIRE_OWNED_REVISION` for an exact commit. Set
`ROVEWIRE_OWNED_UPSTREAM` to build a local Rovewire checkout. A local checkout
uses its `HEAD` unless a branch or revision is specified.
`CARGO_TARGET_DIR` can override the default build output.

- `rovewire-gateway-bridge` exposes the existing stdio contract to TypeScript.
  It starts the selected Gateway executable with `CONFIG --owned`, reads the
  length-prefixed Iroh `EndpointAddr`, and connects with the configured Iroh
  requester key on ALPN `rovewire/gateway/1`.
- `rovewire-gateway` is the upstream CLI. With a database configured it
  serves the Core read and Session APIs. Its CLI configuration builds Core
  with `executor: None`, so `submit_turn` returns `gateway_unavailable`
  before admission.
- `rovewire-gateway-fixture` uses the same upstream Gateway library and
  SQLite-backed NodeCore with `HostAdapter<FakeHost>` injected through
  `CoreConfig.executor`. This loopback qualification entry point supplies
  deterministic native output and content-addressed tool details.

The bridge forwards Hello and Native API JSON without translating fields.
The first frame uses the Hello stream, and each later request opens a fresh
Iroh bidirectional stream. It finishes the request direction, reads exactly
one bounded reply and its FIN, and preserves stdio FIFO order. The two
processes use separate stdin/stdout pipes. Gateway stdout carries readiness
only, and Gateway stdin carries the shutdown EOF.

For a disposable loopback configuration, run the following from the plugin
worktree in WSL.

```sh
bash native/owned-gateway/build.sh
bin="$PWD/.test-dist/rust-gateway-target/debug"
state="$PWD/.test-dist/loopback"
"$bin/rovewire-gateway-bridge" prepare "$state" fixture
ROVEWIRE_RUN_OWNED_E2E=1 npm test
```

Set `gatewayMode: 'owned'`, use `rovewire-gateway-bridge` as
`gatewayCommand`, and pass the Gateway executable, `gateway.json`, and
`requester.json` in that order as `gatewayArgs`. Set `identity` to the
public requester ID printed by `prepare`. The private key stays in the
local state directory. The bridge currently binds a loopback requester with
relays disabled and is built separately from the npm package.

## Native API mapping

`GatewayTransport` implements `ConnectionTransport` and additionally exposes
the seven P2B methods as first-class calls:

| Method | Request fields | Validated result |
| --- | --- | --- |
| `createSession` | `request_id`, `workspace_id`, `profile_json` (JSON text) | Core Session record |
| `submitTurn` | `request_id`, `session_id`, `prompt` | Turn outcome (`task_id`, `attempt_id`, state) |
| `eventsAfter` | `session_id`, `saved_cursor`, `max_entries` | Entries plus watermark |
| `ackCursor` | `session_id`, `cursor` | Acknowledgement |
| `getSessionSnapshot` | `session_id`, `after_cursor`, `max_entries` | Session, tasks, log page, `next_cursor`, `snapshot_cursor`, `has_more` |
| `getDetail` | `session_id`, `detail_ref` | Verified content string |
| `lookup` | `request_id` | Kind plus record |

The `ConnectionTransport` adapter is faithful where the wire allows it and
explicitly refuses where it does not:

| Operation | Behaviour |
| --- | --- |
| `negotiate` | Hello; capabilities come from the acceptance |
| `submit` | `submit_turn`; the payload must carry `session_id` and `prompt` |
| `lookupReceipt` | `lookup` projected onto the canonical receipt grammar |
| `resumeEvents` | `unsupported_capability`: Gateway events are session-scoped pulls |
| `fetchArtifact` | `unsupported_capability`: `get_detail` returns whole content |
| `cancel` | `unsupported_capability`: Core exposes no cancellation over the Gateway |

The adapter never invents wire content. A caller that needs streaming events,
chunked artifacts, or cancellation uses the native methods or the local
cancellation bookkeeping, and gets a typed error telling it so.

## Session replica semantics

A pull is one bounded batch:

1. If the previous commit could not be acknowledged, re-ack the durable cursor
   first.
2. `events_after(session_id, confirmed_cursor, max_entries)`, clamped to
   1..256.
3. Validate the batch against the confirmed cursor (see below).
4. Commit entries, projected task views, and the confirmed cursor in one store
   write.
5. Only after that write, `ack_cursor(session_id, confirmed_cursor)`.

Consequences, each covered by a test:

- Event and cursor are atomic. A store failure leaves the previous cursor and
  no new entries, and no ack is ever sent.
- A lost ack is harmless: the session is marked ack-pending, the next pull
  re-acks the same cursor, and the replayed prefix is matched by cursor so it
  is never inserted twice.
- Duplicates are matched, not trusted: an entry at or below the confirmed
  cursor must equal the stored entry exactly, otherwise the pull fails with
  `conflicting_duplicate` instead of mutating history.
- One batch per session is in flight at a time (`busy` otherwise), and a
  nonempty batch holds the session's transport pull slot until the ack covers
  its last cursor (`backpressure` otherwise).
- Reconnect pulls from the durable cursor; nothing is re-executed because
  replay is read-only over the authoritative log.

Batch validation mirrors the P2C reasons one to one: `gap`, `reordered`,
`in_batch_repeat`, `oversized`, `regressive_watermark`, `false_empty`,
`foreign_session`, `conflicting_duplicate`, `unknown_required_kind`,
`required_host_event`.

### Snapshot paging and watermark

`get_session_snapshot` returns one bounded, resumable page with exactly six
members: `session`, `tasks`, `log`, `next_cursor`, `snapshot_cursor` and
`has_more`. There is no snapshot schema tag on the wire; the Session record
inside the page keeps its own schema. `after_cursor` is the resume position (0
starts a bootstrap) and `max_entries` is clamped to 1-256, so a page always
fits one reply frame. The removed `<= 256` total-snapshot limit is gone:
histories larger than one page are bootstrapped by walking pages.

`recoverSnapshot` walks pages until `has_more` is false, installing the first
page as a replacement of that Session's saved prefix and appending each
continuation page in order, one serialized write per page. It then pulls the
suffix from `snapshot_cursor` through the normal `events_after` path.

Invariants enforced on every page (freeze section 7):

1. `log` is exactly the cursors `(after_cursor, next_cursor]`, contiguous and
   ascending, each entry in the requested Session (`page_after_cursor`,
   `foreign_session`).
2. `next_cursor` is the last returned cursor, or `after_cursor` for an empty
   page, and never exceeds `snapshot_cursor` (`page_next_cursor`).
3. `has_more` is true exactly when `next_cursor < snapshot_cursor`
   (`page_flag`), and a continuable page must advance (`page_no_progress`).
4. `snapshot_cursor` never regresses, whether between pages or against the
   replica's confirmed cursor (`page_regression`).
5. `tasks` is identical on every page of one bootstrap (`tasks_changed`).
6. A page never exceeds the requested page size (`page_oversized`), and a
   bootstrap that never reaches its last page stops at `MAX_SNAPSHOT_PAGES`
   (`page_limit`).
7. Once the last page is installed the assembled prefix is contiguous from
   cursor 1 and ends at the watermark (`page_gap`, `page_watermark`).

Client obligations, also enforced here: only the last page leaves an
acknowledgement pending, so a partially bootstrapped Session is never reported
as caught up; an interrupted bootstrap leaves a contiguous prefix whose
confirmed cursor is the last installed entry (verified by a test); and a page
sequence whose watermark is below the confirmed cursor is refused before
anything is written.

Because the boundary is strictly-after, no entry is delivered by both paths;
if an implementation did overlap, the cursor match would skip the duplicate.

### Detail verification

`detail(sessionId, { id, sha256 })` reads the cache first. A miss asks Core for
the content, computes its SHA-256, and compares it with the pin supplied by
authenticated metadata. A mismatch is `integrity_error` and nothing is cached.
Without a transport, a cached and verified detail is still returned; an
uncached one yields `reconnect_required` rather than a guessed value, and a
corrupt cache entry is reported as `integrity_error`.

### Offline reads

`read(sessionId)` and `confirmedCursor(sessionId)` never touch the transport,
so a host that is offline still shows the last confirmed log, projected tasks,
and verified details.

## Bounds

| Bound | Default | Enforced in |
| --- | --- | --- |
| Event pull size | 256 entries | Transport request clamp, replica commit check |
| Snapshot page size | 256 entries | Transport request clamp, page validator |
| Pages per bootstrap | 4096 | `SessionReplica` |
| One in-flight batch per session | 1 | `SessionReplica` |
| Sessions pulled at once | 16 | `SessionReplica` |
| Simultaneous RPCs per link | 8 | `GatewayTransport` |
| Owned write queue | 8 frames | Owned endpoint |
| Nonempty outstanding pulls per link | 16 | `GatewayTransport` |
| Hello / request / reply frames | 16 KiB / 64 KiB / 8 MiB | Framing |

No event buffer is unbounded: the transport materialises at most one clamped
batch, and the replica stores exactly what it commits.

## Typed failures

`GatewayError.code` distinguishes `disconnected`, `timeout`, `authentication`,
`grant_denied`, `stale_cursor`, `unsupported_capability`,
`gateway_unavailable`, `revoked`, `ingress_rejected`, `backpressure`,
`payload_too_large`, `invalid_request`, `not_found`, `conflict`,
`execution_failed`, `integrity_error`, `protocol_error`, `closed`, `aborted`,
`busy`, and `remote_error`. Unknown peer codes keep their spelling in
`remoteCode`, and `retriable` marks the codes that may be retried unchanged
(`disconnected`, `timeout`, `gateway_unavailable`, `backpressure`).

The names follow freeze section 8: `conflict` (not `idempotency_conflict`)
and `invalid_request` (not `invalid_message`). `revoked` is kept as its own
class so a caller can tell "never allowed" from "withdrawn after the fact".
`ingress_rejected` is local only: Core and the Gateway report a rejected
ingress identity as `execution_failed`, so a peer that sends the local name is
surfaced as `remote_error` rather than trusted as a code this build knows.

The replica maps transport failures onto its own codes: `disconnected` and
`gateway_unavailable` become `offline`, `stale_cursor` stays `stale_cursor`
(the caller should install a snapshot), `timeout` stays `timeout`, and
`backpressure` becomes `busy`.

## Contract deviations and open questions

1. Requester identity. The Hello carries no requester echo, and request bodies
   carry no requester field. Receipt rendering needs a 64-character identity,
   so the transport takes it from the authenticated endpoint identity in
   configuration. With no identity, `negotiate` and `lookupReceipt` fail with
   `authentication` instead of fabricating one.
2. Turn cursor. `submit_turn` reports no session cursor, so the R0 adapter
   reports `'0'` (the "nothing received yet" value) and callers that need the
   real cursor use `eventsAfter`.
3. Unsupported R0 operations. `resumeEvents`, `fetchArtifact`, and `cancel`
   have no Gateway equivalent and fail with `unsupported_capability`. Local
   cancellation intent is still recorded by the client before the call, and a
   disconnect never settles a request as cancelled.
4. Owned endpoint shape. TypeScript reads stdio replies in request order. The native
   bridge uses the upstream readiness and EOF lifecycle and maps each
   exchange onto the Iroh stream defined by P2B.
5. Schema spelling. The replica contract spells its schemas `roverire.*`; this
   implementation reproduces them verbatim and treats the fixtures as
   authoritative. The frozen snapshot reply has no schema tag of its own, and
   the fixture's `snapshot` object reflects that.
6. Snapshot bootstrap bound. Pages are walked until `has_more` is false, with
   `MAX_SNAPSHOT_PAGES` as a runaway guard rather than a contract limit; a
   longer history needs more pages, not a different protocol.
7. Ack during an in-progress batch. The Gateway answers `ack_cursor` with
   `backpressure` while a batch is still being written. The client cannot see
   that state, so it mirrors the rule by holding the session's pull slot until
   the ack succeeds.
8. Cancellation parity. PR #12's guarantee (a cancel recorded during a receipt
   lookup survives recovery) is preserved at the client level. Under the
   Gateway there is no cancel acknowledgement to settle, so the equivalent
   test asserts the retained intent and the untouched task state instead.

## Tests

    npm run typecheck
    npm test
    npm run build

`tests/gateway-wire.test.ts` covers framing, negotiation, envelopes, the six
snapshot page members, and error mapping. `tests/gateway-transport.test.ts`
covers the seven native calls, ordered page requests, pull slots, in-flight
bounds, typed failures, owned and attached disposal, and the PR #12 boundary.
`tests/session-replica.test.ts` is driven by the frozen fixture: snapshot then
suffix, multi-page bootstrap, an interrupted bootstrap, every misaligned-page
rejection, incremental pulls, every rejected batch reason, a lost ack, a crash
before commit, offline reads, and detail digests. `tests/gateway-plugin.test.ts`
covers configuration.
`tests/owned-gateway-e2e.test.ts` checks the stock CLI contract and runs all
seven Native APIs against real Gateway, Core and HostAdapter processes.
It verifies two serial turns, pull/ack paging, snapshot paging, a pinned tool
detail, `lookup`, process reaping, disconnect after admission, and FIFO
reply handling after a timeout. This suite requires the explicit WSL/Linux
build and environment flag above.

For Android packaging, the archive must be built with Linux npm (WSL
included) so the packaged probe keeps mode 0755; a Windows `npm pack` output
is not a deliverable.
## Pi composer attachment uploads

The remote Pi composer stages file receipts in its browser binding and accepts
DSH inline image parts. At submission it uploads attachment chunks through the
Gateway and waits for the final verified acknowledgement before sending the
prompt and manifest. The submission barrier also covers subsequent composer
prompts and steering attempts. A 60-second upload deadline, cancellation or
an upload error releases it and leaves the draft available for retry.

A transient chunk failure retries the same bytes and offset up to twice.
Persisted pending submissions contain the prompt and attachment references.
After a lost submit reply, recovery checks the original Gateway receipt
before retrying the same request ID and manifest.
