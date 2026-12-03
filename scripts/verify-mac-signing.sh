#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
  echo "此验证脚本必须在 macOS 上运行。" >&2
  exit 1
fi
app_path="${1:-release/mac-arm64/DockSSH.app}"
if [[ ! -d "$app_path" ]]; then
  echo "找不到应用包：$app_path" >&2
  exit 1
fi

echo "验证应用签名：$app_path"
codesign --verify --deep --strict --verbose=2 "$app_path"
codesign -dv --verbose=4 "$app_path" 2>&1

if [[ "${REQUIRE_NOTARIZED:-0}" == 1 ]]; then
  spctl --assess --type execute --verbose=4 "$app_path"
  xcrun stapler validate "$app_path"
else
  echo "未启用 REQUIRE_NOTARIZED=1，跳过 Gatekeeper 与公证装订验证。"
fi
