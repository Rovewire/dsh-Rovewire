# J0 development qualification

Candidate: `e8b663999fef181a2acbbf51aa77c5ed14e7c089`

This record preserves the Windows and Android development evidence collected for
J0. It is not a supported-host acceptance result. J0 remains **not qualified and
blocked** until the installable package, supported host, and isolated device
requirements below are satisfied.

## 1. Development environments

The Windows development host ran DeepSeek Harness 0.2.2-rc.3 with Cordis 4.1.0,
Node 24, npm 11, and TypeScript 5.9.3. The plugin package remained version 0.0.0
and was not installed into the active user DSH instance.

The native probe was also exercised on an Android 15 (API 35) x86_64 emulator.
The probe was built with Android NDK 27.0.12077973 for `x86_64-linux-android`.
A Windows loopback mock worker supplied the peer endpoint. No physical Android
device was allocated for this work.

The active user DSH instance and unrelated Android devices were not modified.
No unrelated conversations, plugin data, or user credentials were read.

## 2. Checks performed

The following development checks passed on the candidate:

- clean dependency installation;
- TypeScript type checking;
- all 89 JavaScript tests;
- the TypeScript build;
- npm package-content inspection.

The development tests cover pending-binding persistence before submission,
receipt recovery by the original Request ID, cursor and artifact checkpoints,
no automatic resubmission after a missing receipt, rejection after client close,
child-process and storage-handle disposal, and the TCP bridge development
substitute.

Package inspection found 31 files containing the distribution, README, license,
and package metadata. It did not contain a DSH installation manifest, a client or
configuration UI, or the native probe executable.

For the Android development run:

1. The release probe was cross-compiled for x86_64 Android.
2. ELF inspection confirmed a 64-bit x86-64 Android dynamic executable using the
   Android 64-bit linker.
3. An emulator-only loopback forwarding route carried a `negotiate` request to
   the mock worker and returned a valid R0 response. The probe exited zero.
4. A closed-port negative case reported connection refusal and exited with the
   documented code 3.

The emulator, temporary executable, forwarding rule, mock worker, and temporary
build outputs were removed after the run.

## 3. J0 status

| Requirement | Status | Reason |
| --- | --- | --- |
| Supported released DSH host | Untested | Only a Windows release candidate was inspected. |
| Installable package and manifest | Fail: deliverable gap | The package lacks a confirmed DSH manifest and host API declaration. |
| Ordinary installation and connection settings | Fail: deliverable gap | No user-facing installation flow or configuration entry is packaged. |
| Host enable, disable, and dispose | Untested | Development lifecycle tests are not supported-host evidence. |
| Real Cordis KV persistence | Untested | Development backends do not establish host storage behavior. |
| Pending recovery after host cold restart | Untested | Only development process-restart evidence exists. |
| Disable blocking new calls | Untested | Client-close behavior does not prove host disable behavior. |
| Local chat after plugin removal | Untested | The active user installation was intentionally not modified. |
| Ordinary conversation bypass | Untested | No session capture exists yet; host bypass still requires acceptance. |
| Native ABI, permissions, and packaging | Fail: deliverable gap | Only the x86_64 development probe was exercised; the package omits it. |

These deliverable gaps do not establish a defect in DSH itself. No J0 requirement
is marked as passed on supported-host evidence.

## 4. Gateway transport integration requirements

The R1 transport should preserve `PeerClient`, pending-binding persistence,
receipt validation, cancellation, and recovery while replacing the R0 stdio
transport. The existing six operations map as follows:

- **Negotiate:** inject supported protocol versions and capabilities and reject
  unknown required capabilities.
- **Submit:** persist pending state before transport submission; preserve the
  Request ID, worker identity, input digest, capability, and payload.
- **Lookup receipt:** query the original requester/request/worker scope, preserve
  `not_found` as an unresolved binding, and never automatically resubmit.
- **Resume events:** replay from the durable cursor and acknowledge progress only
  after the event and cursor are committed locally.
- **Fetch artifact:** preserve bounded chunks, offset and length validation, and
  full and chunk digest verification.
- **Cancel:** persist cancellation intent before transport delivery; transport
  abortion is not task cancellation.

Cross-cutting requirements:

- Bounded write queues and event buffers with explicit backpressure.
- Manual acknowledgement or bounded pull so Gateway progress cannot outrun local
  durable storage.
- Enumeration of pending, running, and cancellation-pending bindings after
  reactivation.
- Distinct typed errors for disconnection, timeout, authentication, denied grants,
  stale cursors, unsupported capabilities, and unavailable Gateways.
- Distinct disposal for an owned Gateway process and an attached shared Gateway.
- Contract tests for reconnect, stale cursors, backpressure, cancellation races,
  cold restart, and connection shutdown.

The additive Agent Session API also requires Session creation and submission,
Session-level event replay and snapshots, lazy detail retrieval, and persistent
Replica synchronization. These are separate from the existing project.test
contract.

## 5. Connection shutdown observation

A development run observed a response-loss race when the probe received stdin EOF
immediately after a request. Keeping stdin open briefly allowed the response to
arrive. The probe shuts down socket writes on EOF, and the forwarding route closed
before the response was observed.

The observation correlates immediate EOF with response loss. It does not isolate
the root cause among the probe, mock worker, and Android forwarding implementation.
The long-lived plugin stdio session does not normally exercise this one-shot
pattern, so no probe change was made.

R1 connection contract tests should cover half-close, response draining, explicit
pending-call failure, and process disposal over both direct TCP and Android
forwarding. Reconnection must recover by lookup without repeating execution.

## 6. Remaining acceptance prerequisites

- A supported released Mobile host and confirmed host API range.
- A confirmed manifest, installation channel, and declarative settings contract.
- A complete installable package with supported Android ABI and lifecycle behavior.
- An isolated DSH profile and explicitly assigned device, test window, ports,
  temporary directories, and package identity.
- Real host storage, lifecycle, removal, cold-restart, and conversation-bypass
  evidence.
- The reviewed R1 Gateway native contract and a configured LAN worker.
- Supported host lifecycle hooks with strict Request ID correlation and
  deterministic reconciliation when no terminal outcome was delivered.

No source or test behavior was changed by this qualification record.
