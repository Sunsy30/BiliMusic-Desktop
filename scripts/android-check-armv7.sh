#!/usr/bin/env bash
# Type-check the real car host without Gradle, APK packaging or a frontend build.
set -euo pipefail
cd "$(dirname "$0")/.."

case "$(uname -s)" in
  Linux) host=linux-x86_64 ;;
  Darwin) host=darwin-x86_64 ;;
  *) echo 'Run the ARMv7 check on Linux or macOS.' >&2; exit 1 ;;
esac
ndk="${NDK_HOME:-${ANDROID_NDK_HOME:-${ANDROID_HOME:-$HOME/Library/Android/sdk}/ndk/27.2.12479018}}"
toolchain="$ndk/toolchains/llvm/prebuilt/$host"
if [[ ! -x "$toolchain/bin/llvm-ar" ]]; then
  echo "Android NDK toolchain not found in $toolchain. Set NDK_HOME." >&2
  exit 1
fi

config=src-tauri/tauri.large-screen.conf.json
api=$(node -p "require('./$config').bundle.android.minSdkVersion")
target="armv7a-linux-androideabi$api"
export CC_armv7_linux_androideabi="$toolchain/bin/$target-clang"
export CXX_armv7_linux_androideabi="$toolchain/bin/$target-clang++"
export AR_armv7_linux_androideabi="$toolchain/bin/llvm-ar"
export BINDGEN_EXTRA_CLANG_ARGS_armv7_linux_androideabi="--target=$target --sysroot=\"$toolchain/sysroot\""
export TAURI_CONFIG
TAURI_CONFIG=$(cat "$config")
cargo check --locked --lib --manifest-path src-tauri/Cargo.toml --target armv7-linux-androideabi
