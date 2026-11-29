# R0 relay probe

The connection layer never learns how bytes reach a peer. On a desktop test run
the peer is a child process; on DSH Mobile it is a native probe that forwards
the same NDJSON frames to a worker on the development host.

```text
host (plugin)                      device                 development host
StdioNdjsonTransport
  └─ spawn bin/relay-probe ──stdin/stdout──▶ relay-probe ──TCP 127.0.0.1:19301──▶ worker
```

`bin/relay-probe` is built from `native/relay-probe` and shipped inside the
packaged plugin. The port is exposed by:

```sh
adb -s <serial> reverse tcp:19301 tcp:19301
```

Use only ports in the assigned development range (19300–19399) and remove only
your own forwards when done:

```sh
adb -s <serial> reverse --remove tcp:19301
```

Never run `adb reverse --remove-all`: other tooling may own forwards on the
same device.

## Build

Requirements: Rust with the `x86_64-linux-android` target and Android NDK r27
(or newer).

```sh
rustup target add x86_64-linux-android
ANDROID_NDK_HOME=/path/to/ndk \
  native/relay-probe/build.sh /path/to/package/bin/relay-probe
```

The script pins the NDK clang linker for the target and copies the release
binary to the given output path. Output is a development artifact: it is never
committed.

## Packaging

R0 packages follow the `experiments/dsh-host-probe/pack.py` conventions:

- the archive is `package/…` gzipped tar with `package.json`, the Cordis patch
  fragment, the built JS, and `bin/relay-probe`;
- `bin/relay-probe` is mode `0755`, ELF64 little-endian, `ET_DYN`,
  `e_machine` 62 (x86_64), and its `PT_INTERP` is `/system/bin/linker64`;
- the binary lives only under `/tmp/` while staging and is removed afterwards.

Validate before installing:

```sh
readelf -h -l bin/relay-probe | grep -E 'Class|Machine|Type|interpreter'
```

## Probe contract

`relay-probe` interprets nothing:

| Argument | Meaning |
| --- | --- |
| `--relay host:port` | Worker endpoint; defaults to `127.0.0.1:19301` |
| `--connect-timeout-ms N` | Bounded connect retry window; defaults to 5000 |

Every stdin line is forwarded to the socket and every socket line is forwarded
to stdout, unbuffered. A closed stdin shuts the socket down, so a host that dies
leaves no orphan probe. Connect failure prints one diagnostic on stderr and
exits with status 3; framing, correlation, and validation stay in
`StdioNdjsonTransport`.

The plugin exposes the adapter as:

```ts
import { createRelayProbeTransport } from '@rovewire-labs/dsh-rovewire';

const transport = createRelayProbeTransport({ relay: '127.0.0.1:19301' });
```

Relay endpoints are validated before they become probe arguments (hostname,
IPv4, or bracketed IPv6 plus a port in 1–65535).

## Worker side

The worker speaks the same six operations the transport already uses
(`negotiate`, `submit`, `lookup_receipt`, `resume_events`,
`fetch_artifact`, `cancel`) as one JSON object per line over TCP. It must
answer `lookup_receipt` with the canonical two-line text

```text
id=<64-character requester identity>
receipt=<not_found | taskId running | taskId outcome_unknown | taskId dispatch_denied | taskId <signed 32-bit exit code>>
```

and it must persist receipts across its own restarts, so a host restart can
still recover the original task. If the worker loses its receipts, the host
treats the answer as `not_found` and keeps the local binding as `unknown`; it
never resubmits.

## End-to-end harness

1. Start the worker on the development host and confirm it listens on the
   assigned port.
2. `adb -s <serial> reverse tcp:19301 tcp:19301`.
3. Install the packaged plugin into the DSH Mobile profile
   (`dsh plugin --profile <name> add <package.tgz>` applies a bundle patch when
   the package declares `dsh.bundle`) and boot the host.
4. Exercise the scenario: negotiate → submit → stop the plugin or host →
   restart → recover by `requestId` → verify the artifact digest.
5. Confirm no probe process survives (`ps -A | grep relay-probe`) and remove
   the forward.

This probe is an R0 development adapter. R1 replaces it with the formal gateway
client behind the same `ConnectionTransport` interface.
