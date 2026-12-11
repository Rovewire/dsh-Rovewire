# dsh2pi real-chain acceptance (DSH → Rust Gateway → Pi)

Status: **WSL-hosted real-chain acceptance passed** without a wire-compat shim.
A **Windows browser lab** pass against a scripted in-process gateway is a
separate evidence set. A **Windows-native real-stack** run was not performed.
The three scopes are kept separate below and must not be combined into one
acceptance claim.

## Run revisions

| Component | Branch used for the run | Commit used | Current main on 2026-12-10 |
| --- | --- | --- | --- |
| Rust Gateway | `feat/dsh2pi-pi-host-wiring` | `8dd22835e2b971052eb58ec56289d2429ef1be9c` | `7823797` |
| Pi connector (`pi-Rovewire`) | `feat/dsh2pi-pi-host-adapter` | `130a9d39410f9712298cbf4431940a679d2f53d7` | `4b43384` |
| DSH requester | `feat/dsh2pi-pi-host-requester` | `2a77823c85bbef9ca8649b6888d64e9cfe710940` | `a5bf996` |
| Pi runtime | `@earendil-works/pi-coding-agent` | `1.8.0` | `1.8.0` |

The result applies to the commits used for the run. Current main is listed for
navigation only; rerun the chain before claiming acceptance on a different
revision.

## Command

```bash
# Windows: compile the TypeScript tests (the linux-x64 tsc package is absent)
node node_modules/typescript/bin/tsc -p tsconfig.test.json

# WSL: real chain with the wire-compat shim disabled
ROVEWIRE_RUN_PI_HOST_E2E=1 ROVEWIRE_PI_HOST_STRICT_ARTIFACT=1 \
  node --test --test-reporter=spec .test-dist/tests/pi-host-e2e.test.js
```

The strict run hashes and executes the Gateway binaries, adapter build, and
Linux Pi package directly without the wire-compat shim. Set `PI_ROVEWIRE_DIR`
to the built adapter with Linux Pi dependencies and `TMPDIR` to an existing test
directory when the test state needs to stay under the workspace. The
compatibility run stages a disposable adapter copy before applying its shim.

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

| Evidence set | Environment | Gateway and Pi | Result |
| --- | --- | --- | --- |
| Real chain | WSL2 Linux | Real Rust Gateway, real Node connector, isolated real Pi 1.8.0 | **Passed** at the run revisions |
| Windows browser lab | Windows DSH Web UI | Scripted in-process `LabGateway`, scripted host adapter | **Passed** as separate UI evidence; not the real stack |
| Windows-native real stack | Windows | Real Rust Gateway and real Pi | **Not run** |

The WSL run exercises the real DSH requester transport (`GatewayTransport`).
The Windows lab proves the real DSH Web UI states and live rendering against a
scripted gateway (see `dsh2pi-windows-acceptance.md`). The Gateway has no
working MSVC toolchain on the Windows host, so the Windows lab is not a
Windows-native Gateway acceptance. macOS has not been run; Linux coverage is
WSL only.

## Host-private content

History, live frames, and detail were checked for credentials, absolute host
paths, and reasoning text. Detail is only served through the authorized path and
the reader verifies the SHA-256 digest; a forged reference is refused.
