#!/usr/bin/env bash
set -euo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(cd -- "$here/../.." && pwd -P)

out="$repo/.test-dist"
mkdir -p "$out"
scratch=$(mktemp -d "$out/owned-gateway.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT

branch="${ROVEWIRE_OWNED_BRANCH:-main}"
git_cmd=(git)
if [[ -n "${ROVEWIRE_OWNED_UPSTREAM:-}" ]]; then
  upstream=$(cd -- "$ROVEWIRE_OWNED_UPSTREAM" && pwd -P)
  if ! git -C "$upstream" rev-parse --git-dir >/dev/null 2>&1; then
    # WSL Git cannot resolve the Windows gitdir of a Windows-created worktree.
    git_cmd=(git.exe)
    upstream=$(wslpath -w "$upstream")
  fi
  ref=HEAD
  if [[ -n "${ROVEWIRE_OWNED_BRANCH:-}" ]]; then
    ref="refs/heads/$branch"
  fi
  ref="${ROVEWIRE_OWNED_REVISION:-$ref}"
else
  upstream="$scratch/upstream"
  git init --quiet "$upstream"
  git -C "$upstream" fetch --quiet --no-tags --depth=1 \
    https://github.com/Rovewire/Rovewire.git "${ROVEWIRE_OWNED_REVISION:-refs/heads/$branch}"
  ref=FETCH_HEAD
fi
revision=$("${git_cmd[@]}" -C "$upstream" rev-parse --verify "$ref^{commit}")
printf 'Building Rovewire Gateway from %s\n' "$revision"

stage="$scratch/source"
target="${CARGO_TARGET_DIR:-$out/rust-gateway-target}"

# Stage the pinned source so Cargo can extend the workspace and lockfile locally.
mkdir -p "$stage"
"${git_cmd[@]}" -C "$upstream" archive "$revision" | tar -xf - -C "$stage"
mkdir -p "$stage/dsh-owned"
cp "$here/Cargo.toml" "$stage/dsh-owned/"
cp -R "$here/src" "$stage/dsh-owned/"
sed -i 's/^members = \[/members = ["dsh-owned", /' "$stage/Cargo.toml"

export CARGO_PROFILE_DEV_DEBUG=0
cargo build --manifest-path "$stage/Cargo.toml" --target-dir "$target" \
  -p rovewire-gateway -p dsh-owned-gateway
