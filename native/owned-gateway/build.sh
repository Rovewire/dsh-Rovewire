#!/usr/bin/env bash
set -euo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(cd -- "$here/../.." && pwd -P)

# The dsh2pi "real stack" builds the stock Gateway from the wiring branch rather
# than a pinned upstream release. The wiring worktree is the default `upstream`;
# its HEAD is a plain commit that is reachable in the shared object database, so
# it can be exported by pinned revision exactly like the old fixed value.
#
# Overridable for reproducibility:
#   ROVEWIRE_OWNED_UPSTREAM  path to the wiring worktree
#   ROVEWIRE_OWNED_BRANCH    branch name used to resolve the default revision
#   ROVEWIRE_OWNED_REVISION  exact commit SHA (wins over the branch)
upstream=$(cd -- "${ROVEWIRE_OWNED_UPSTREAM:-$repo/../dsh2pi-wiring}" && pwd -P)
branch="${ROVEWIRE_OWNED_BRANCH:-feat/dsh2pi-pi-host-wiring}"

# A git worktree's `.git` file may reference a Windows `D:/...` gitdir that a
# WSL git cannot follow. The main Rovewire repository shares the same object
# database, so fall back to it for the export when the worktree itself does not
# resolve here (the resolved commit SHA is identical).
git_source="$upstream"
if ! git -C "$git_source" rev-parse --git-dir >/dev/null 2>&1; then
  # The main repo shares the object database but is checked out on a different
  # branch, so resolve the wiring branch explicitly rather than by its HEAD.
  git_source=$(cd -- "$upstream/../../Rovewire" && pwd -P)
fi

if [[ -n "${ROVEWIRE_OWNED_REVISION:-}" ]]; then
  revision="$ROVEWIRE_OWNED_REVISION"
elif revision=$(git -C "$upstream" rev-parse HEAD 2>/dev/null); then
  :
else
  revision=$(git -C "$git_source" rev-parse "$branch")
fi

stage="$repo/.test-dist/rust-gateway-source"
target="$repo/.test-dist/rust-gateway-target"

# Stage the pinned source so Cargo can extend the workspace and lockfile locally.
mkdir -p "$stage"
git -c safe.directory="$git_source" -C "$git_source" archive "$revision" | tar -xf - -C "$stage"
mkdir -p "$stage/dsh-owned"
cp "$here/Cargo.toml" "$stage/dsh-owned/"
cp -R "$here/src" "$stage/dsh-owned/"
sed -i 's/^members = \[/members = ["dsh-owned", /' "$stage/Cargo.toml"

export CARGO_PROFILE_DEV_DEBUG=0
cargo build --manifest-path "$stage/Cargo.toml" --target-dir "$target" \
  -p rovewire-gateway -p dsh-owned-gateway
