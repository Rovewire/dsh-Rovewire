# dsh2pi real-chain acceptance (DSH → Rust Gateway → Pi)

Status: real end-to-end acceptance, WSL-hosted, passed without a wire-compat
shim. A Windows browser pass against the real stack was **not** run; see
"Coverage boundary".

## Pinned revisions

| Component | Branch | Commit |
| --- | --- | --- |
| Rust Gateway | `feat/dsh2pi-pi-host-wiring` | `8dd22835e2b971052eb58ec56289d2429ef1be9c` |
| Pi adapter (`pi-Rovewire`) | `feat/dsh2pi-pi-host-adapter` | `130a9d39410f9712298cbf4431940a679d2f53d7` |
| DSH requester | `feat/dsh2pi-pi-host-requester` | `2a77823c85bbef9ca8649b6888d64e9cfe710940` |
| Pi runtime | `@earendil-works/pi-coding-agent` | `1.8.0` |

## Command

```bash
# Windows: compile the TypeScript tests (the linux-x64 tsc package is absent)
node node_modules/typescript/bin/tsc -p tsconfig.test.json

# WSL: real chain, fresh adapter cache, shim disabled
rm -rf /tmp/dsh2pi-e2e-cache
ROVEWIRE_RUN_PI_HOST_E2E=1 ROVEWIRE_PI_HOST_STRICT_ARTIFACT=1 \
  node --test --test-reporter=spec .test-dist/tests/pi-host-e2e.test.js
```

The test copies the adapter and the Pi package to `/tmp/dsh2pi-e2e-cache` and
loads them from the native Linux filesystem. `STRICT_ARTIFACT=1` disables the
wire-compat shim, so the run exercises exactly the shipped adapter and Gateway.

## Result (sanitized log)

```
discovery: capability negotiated, host pi-rovewire:c60ccbb92e88f04a2bc11657
catalog status={"kind":"ready"}; 1 session in ws
open: session 57457c8e-fbba-4dce-820d-ff9735672e03 imported marker HISTORY-MARKER-d6b7380b
live-before-settle: draft=true tool=true busyCode=session_busy
DSH live overlay verified=true
settlement: one final, one tool result, no busy double-write
get_detail verified sha=464268862a11…; forged ref refused
no credential, private path, or reasoning in history/live/detail
reconnect: no duplicate final or tool result
lost receipt: replay stable, new id ran again, native user rows=2
durability: adapter+gateway restarted, events reconciled without re-running
continue-only: two messages on one native session; create=grant_denied
disabled: capability absent, host ops unsupported, zero provider calls
ALL ACCEPTANCE CHECKS PASSED
tests 1, pass 1, fail 0
```

## Execution accounting

- Two user messages written to the same native session in continue-only mode.
- Lost receipt: the same request id replays to the stored state (one execution);
  a deliberate second send with a new id executes again; native user rows = 2.
- Adapter and Gateway restarted separately: durable events reconciled, zero
  prompt re-runs.
- Disabled host: zero provider calls, host operations `unsupported_capability`.
- Busy session: `session_busy`, no double write.

## Coverage boundary

- Verified: the real DSH requester transport (`GatewayTransport`) against the
  real Rust Gateway, the real Node adapter, and isolated real Pi 1.8.0. This is
  the same requester stack the Web UI uses.
- Verified: the Web UI states and live rendering against a scripted in-process
  Gateway on the real Windows browser (see `dsh2pi-windows-acceptance.md`).
- Not verified: the Windows browser pointed at the real Rust stack. The Gateway
  runs only inside WSL (no working MSVC toolchain on the Windows host), so this
  is not a Windows-native Gateway acceptance.
- Not verified: macOS; Linux coverage is WSL only.

## Host-private content

History, live frames, and detail were checked for credentials, absolute host
paths, and reasoning text. Detail is only served through the authorized path and
the reader verifies the SHA-256 digest; a forged reference is refused.