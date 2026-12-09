#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(cd -- "$script_dir/../.." && pwd -P)
state="$repo/.test-dist/rovewire-lab"
port=18471
pidfile="$state/dsh.pid"
log="$state/dsh.log"
health="http://127.0.0.1:$port/rovewire-connect/health"

is_lab() {
  local pid=$1
  [[ "$pid" =~ ^[0-9]+$ && -r "/proc/$pid/environ" ]] &&
    grep -zFxq "ROVEWIRE_LAB_STATE=$state" "/proc/$pid/environ"
}

pid() {
  [[ -f "$pidfile" ]] && cat -- "$pidfile"
}

case "${1:-status}" in
  serve)
    mode=${2:-simulated}
    case "$mode" in
      simulated|owned|owned-host|owned-continue-only|owned-disabled) ;;
      *) printf 'Unknown lab mode: %s\n' "$mode" >&2; exit 2 ;;
    esac
    existing=$(pid || true)
    if is_lab "$existing"; then
      grep -zFxq "ROVEWIRE_LAB_MODE=$mode" "/proc/$existing/environ" || {
        echo 'Stop the current lab before changing mode.' >&2
        exit 1
      }
      printf 'Already running (WSL PID %s), %s\n' "$existing" "$health"
      exit 0
    fi
    runtime="$state/runtime"
    if [[ -f "$state/runtime-alt.path" ]]; then runtime=$(cat -- "$state/runtime-alt.path"); fi
    runtime="${ROVEWIRE_DSH_RUNTIME:-$runtime}"
    test -f "$runtime/node_modules/@deepseek-ai/dsh/lib/bin.js" || {
      echo 'Install @deepseek-ai/dsh@0.2.2-rc.3 into the lab runtime first.' >&2
      exit 1
    }
    node "$script_dir/prepare-native-host.mjs" "$runtime"
    test -f "$repo/dist/index.js"
    if [[ "$mode" == owned || "$mode" == owned-* ]]; then
      for binary in rovewire-gateway-bridge rovewire-gateway-fixture; do
        test -x "$repo/.test-dist/rust-gateway-target/debug/$binary" || {
          echo 'Build the owned Gateway first with bash native/owned-gateway/build.sh.' >&2
          exit 1
        }
      done
    else
      test -f "$repo/.test-dist/tests/fixtures/fake-gateway.js"
    fi
    if curl --noproxy '*' --silent --max-time 1 -o /dev/null "$health"; then
      printf 'Port %s is already in use\n' "$port" >&2
      exit 1
    fi
    mkdir -p "$state"
    home_file="$state/dsh-home.path"
    lab_home=''
    if [[ -f "$home_file" ]]; then lab_home=$(cat -- "$home_file"); fi
    # DSH creates many fallback package links at startup. Keep its lab profile on WSL's Linux filesystem.
    if [[ "$lab_home" != /tmp/rovewire-dsh-desktop.* || ! -d "$lab_home" || ! -O "$lab_home" ]]; then
      lab_home=$(mktemp -d /tmp/rovewire-dsh-desktop.XXXXXX)
      printf '%s\n' "$lab_home" > "$home_file"
    fi
    profile="$lab_home/profiles/rovewire-lab"
    mkdir -p "$profile/node_modules" "$state/fixture" "$state/replica"
    cat > "$profile/package.json" <<'JSON'
{
  "name": "rovewire-lab-desktop-profile",
  "private": true,
  "dependencies": { "dsh-rovewire-local-lab": "file:local-lab" },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-rovewire-local-lab"]
    }
  }
}
JSON
    ln -sfn "$script_dir" "$profile/node_modules/dsh-rovewire-local-lab"
    printf '[]\n' > "$profile/cordis.patch.yml"
    cd -- "$repo"
    : > "$log"
    printf '%s\n' "$$" > "$pidfile"
    export DSH_HOME="$lab_home" ROVEWIRE_LAB_STATE="$state" ROVEWIRE_LAB_MODE="$mode" DSH_TELEMETRY_DISABLED=1
    exec node --expose-internals "$runtime/node_modules/@deepseek-ai/dsh/lib/bin.js" --profile rovewire-lab --host 127.0.0.1 --port "$port" --no-open >>"$log" 2>&1
    ;;
  status)
    existing=$(pid || true)
    if is_lab "$existing"; then
      curl --noproxy '*' --fail --silent --show-error --max-time 3 "$health"
      printf '\nWSL PID %s, http://127.0.0.1:%s/\n' "$existing" "$port"
    else
      printf 'Rovewire lab is stopped.\n'
    fi
    ;;
  stop)
    existing=$(pid || true)
    if is_lab "$existing"; then
      kill -TERM "$existing"
      for _ in {1..45}; do
        if ! is_lab "$existing" && ! curl --noproxy '*' --silent --max-time 1 -o /dev/null "$health"; then break; fi
        sleep 0.2
      done
      if is_lab "$existing"; then
        kill -KILL "$existing"
        for _ in {1..15}; do
          if ! is_lab "$existing"; then break; fi
          sleep 0.2
        done
      fi
      if is_lab "$existing" || curl --noproxy '*' --silent --max-time 1 -o /dev/null "$health"; then
        printf 'The lab still holds port %s (original WSL PID %s).\n' "$port" "$existing" >&2
        exit 1
      fi
    fi
    rm -f -- "$pidfile"
    printf 'Rovewire lab is stopped.\n'
    ;;
  *)
    printf 'Usage: %s {serve [simulated|owned]|status|stop}\n' "$0" >&2; exit 2
    ;;
esac
