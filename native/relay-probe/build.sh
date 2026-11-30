#!/bin/sh
# Cross-compile the R0 relay probe for an Android x86_64 host (MuMu/emulator).
#
# The probe is a development artifact: it is built into bin/relay-probe at
# packaging time and never committed. Requires an Android NDK r27 (or newer)
# and the Rust target installed with:
#   rustup target add x86_64-linux-android
set -eu

: "${ANDROID_NDK_HOME:?set ANDROID_NDK_HOME to the NDK root}"
TARGET=x86_64-linux-android
API=24
LINKER="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/${TARGET}${API}-clang"
[ -x "$LINKER" ] || { echo "missing NDK linker: $LINKER" >&2; exit 1; }

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
output=${1:-"$here/relay-probe"}

CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER="$LINKER" \
  cargo build --locked --release --target "$TARGET" --manifest-path "$here/Cargo.toml"
cp "$here/target/$TARGET/release/relay-probe" "$output"
echo "built $output"
