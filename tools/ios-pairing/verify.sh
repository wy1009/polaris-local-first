#!/usr/bin/env bash
set -euo pipefail
stage=$1
app=$2
probe="${RUNNER_TEMP:?}/polaris-login-check"
[[ -d "$app" ]]
device=$(xcrun simctl list devices available -j | python3 -c 'import json,sys; print(next(d["udid"] for group in json.load(sys.stdin)["devices"].values() for d in group if d["name"].startswith("iPhone")))')
build=(-project "$probe/PolarisPairingCheck.xcodeproj" -scheme Pairing -configuration Debug
  -destination "platform=iOS Simulator,id=$device" -parallel-testing-enabled NO -derivedDataPath "$probe/build")
case "$stage" in
  build)
    defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false
    if ! xcrun simctl list devices booted | grep -Fq "$device"; then xcrun simctl boot "$device"; fi
    mkdir -p "$probe"
    cp -R tools/ios-pairing/project.yml tools/ios-pairing/Driver.swift tools/ios-pairing/Tests "$probe/"
    (cd "$probe" && xcodegen generate)
    xcodebuild -quiet "${build[@]}" build-for-testing
    exit ;;
  install)
    xcrun simctl bootstatus "$device" -b
    xcrun simctl install "$device" "$app"
    exit ;;
  login|dom) ;;
  *) exit 2 ;;
esac
trap 'if [[ -n "${fixture:-}" ]]; then kill "$fixture" 2>/dev/null || true; fi; rm -rf "$probe"' EXIT
# The simulator trusts this fixture CA for this disposable CI run. The app uses normal HTTPS.
cat >"$probe/ca.cnf" <<'CONF'
[req]
prompt=no
distinguished_name=subject
x509_extensions=ca
[subject]
CN=Polaris test CA
[ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
CONF
openssl req -new -x509 -newkey rsa:2048 -nodes -days 2 -sha256 -config "$probe/ca.cnf" \
  -keyout "$probe/ca.key" -out "$probe/ca.pem" 2>/dev/null
openssl req -new -newkey rsa:2048 -nodes -subj '/CN=localhost' -keyout "$probe/leaf.key" -out "$probe/leaf.csr" 2>/dev/null
cat >"$probe/leaf.ext" <<'EXT'
basicConstraints=critical,CA:FALSE
subjectAltName=DNS:localhost,IP:127.0.0.1
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
EXT
openssl x509 -req -in "$probe/leaf.csr" -CA "$probe/ca.pem" -CAkey "$probe/ca.key" -CAcreateserial \
  -days 2 -sha256 -extfile "$probe/leaf.ext" -out "$probe/leaf.pem"
openssl x509 -in "$probe/ca.pem" -outform DER -out "$probe/ca.cer"
xcrun simctl keychain "$device" add-root-cert "$probe/ca.cer"
node tools/ios-pairing/fixture.mjs "$probe/leaf.pem" "$probe/leaf.key" &
fixture=$!
deadline=$((SECONDS + 120))
until curl --silent --fail --max-time 3 --cacert "$probe/ca.pem" https://127.0.0.1:47891/health >/dev/null; do
  if ! kill -0 "$fixture" 2>/dev/null; then
    echo 'HTTPS fixture exited before it could accept connections' >&2
    wait "$fixture"
    exit 1
  fi
  if (( SECONDS >= deadline )); then
    echo 'HTTPS fixture did not become ready in two minutes' >&2
    exit 1
  fi
  sleep 1
done
start_mac() {
  node tools/ios-pairing/mac.mjs "$RUNNER_TEMP/Polaris.app/Contents/MacOS/Polaris" >"$RUNNER_TEMP/parity-mac.log" 2>&1 &
  mac_pid=$!
}
mac_pid=''
trap 'test ! -f "$RUNNER_TEMP/parity-mac.log" || cat "$RUNNER_TEMP/parity-mac.log"; test -z "$mac_pid" || kill "$mac_pid" 2>/dev/null || true; kill "$fixture" 2>/dev/null || true' EXIT
if [[ "$stage" == dom ]]; then
  xcrun simctl launch "$device" com.alyssa.polaris
  stage_deadline=$((SECONDS + 600))
  reopened=0
  while (( SECONDS < stage_deadline )); do
    state=$(curl -fsS --max-time 4 --cacert "$probe/ca.pem" https://127.0.0.1:47891/__test/phone-stage || true)
    case "$state" in
      passed) break ;;
      phone-edited) if [[ -z "$mac_pid" ]]; then start_mac; fi ;;
      failed-*) echo "$state"; exit 1 ;;
      phone-read)
        if (( ! reopened )); then
          xcrun simctl terminate "$device" com.alyssa.polaris
          xcrun simctl launch "$device" com.alyssa.polaris
          reopened=1
        fi ;;
    esac
    sleep 2
  done
  if [[ "$state" != passed ]]; then
    root=$(xcrun simctl get_app_container "$device" com.alyssa.polaris data)
    python3 - "$root" <<'PYLOG'
from pathlib import Path
import sqlite3,sys
for db in Path(sys.argv[1]).rglob('*.sqlite3'):
    if 'localstorage' not in str(db).lower(): continue
    try:
        value = sqlite3.connect(f'file:{db}?mode=ro',uri=True).execute("SELECT value FROM ItemTable WHERE key='polaris.ci.phone'").fetchone()
        if value: print('UI last stage',value[0])
    except sqlite3.Error: pass
PYLOG
    exit 1
  fi
else
  start_mac
  xcodebuild "${build[@]}" -collect-test-diagnostics never test-without-building
fi

wait "$mac_pid"
