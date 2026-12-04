#!/usr/bin/env bash
set -euo pipefail
app=$1
[[ -d "$app" ]]
probe=$(mktemp -d)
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
cp -R tools/ios-pairing/project.yml tools/ios-pairing/Driver.swift tools/ios-pairing/Tests "$probe/"
(cd "$probe" && xcodegen generate)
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
device=$(xcrun simctl list devices available -j | python3 -c 'import json,sys; print(next(d["udid"] for group in json.load(sys.stdin)["devices"].values() for d in group if d["name"].startswith("iPhone")))')
build=(-project "$probe/PolarisPairingCheck.xcodeproj" -scheme Pairing -configuration Debug
  -destination "platform=iOS Simulator,id=$device" -parallel-testing-enabled NO -derivedDataPath "$probe/build")
xcodebuild -quiet "${build[@]}" build-for-testing
xcrun simctl bootstatus "$device" -b
xcrun simctl keychain "$device" add-root-cert "$probe/ca.cer"
xcrun simctl install "$device" "$app"
xcodebuild "${build[@]}" -collect-test-diagnostics never test-without-building
