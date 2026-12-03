#!/usr/bin/env bash
set -euo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(cd -- "$here/../.." && pwd -P)
upstream=$(cd -- "${1:-$repo/../../Rovewire}" && pwd -P)
revision=a5d285322fca43a5d2921565c3ed074deefb8497
stage="$repo/.test-dist/rust-gateway-source"
target="$repo/.test-dist/rust-gateway-target"

# Stage the pinned source so Cargo can extend the workspace and lockfile locally.
mkdir -p "$stage"
git -c safe.directory="$upstream" -C "$upstream" archive "$revision" | tar -xf - -C "$stage"
mkdir -p "$stage/dsh-owned"
cp "$here/Cargo.toml" "$stage/dsh-owned/"
cp -R "$here/src" "$stage/dsh-owned/"
sed -i 's/^members = \[/members = ["dsh-owned", /' "$stage/Cargo.toml"

export CARGO_PROFILE_DEV_DEBUG=0
cargo build --manifest-path "$stage/Cargo.toml" --target-dir "$target" \
  -p rovewire-gateway -p dsh-owned-gateway
