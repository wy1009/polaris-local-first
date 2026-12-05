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
    mkdir -p "$probe"
    cp -R tools/ios-pairing/project.yml tools/ios-pairing/Driver.swift tools/ios-pairing/Tests "$probe/"
    (cd "$probe" && xcodegen generate)
    xcodebuild -quiet "${build[@]}" build-for-testing
    exit ;;
  install)
    defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false
    # The distributed device IPA stays unsigned. Give the simulator its own disposable
    # application identifier so that it exercises the normal keychain across launches.
    cat >"$probe/sim-entitlements.plist" <<'ENTITLEMENTS'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>application-identifier</key><string>TESTPOLARS.com.alyssa.polaris</string>
<key>keychain-access-groups</key><array><string>TESTPOLARS.com.alyssa.polaris</string></array>
</dict></plist>
ENTITLEMENTS
    codesign --force --sign - --entitlements "$probe/sim-entitlements.plist" "$app"
    xcrun simctl bootstatus "$device" -b
    xcrun simctl install "$device" "$app"
    exit ;;
  login) ;;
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
xcodebuild "${build[@]}" -collect-test-diagnostics never test-without-building
