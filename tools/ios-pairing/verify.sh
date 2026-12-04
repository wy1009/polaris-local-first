#!/usr/bin/env bash
set -euo pipefail
device=$1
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
xcrun simctl keychain "$device" add-root-cert "$probe/ca.cer"
cp -R tools/ios-pairing/project.yml tools/ios-pairing/Driver.swift tools/ios-pairing/Tests "$probe/"
(cd "$probe" && xcodegen generate)
node tools/ios-pairing/fixture.mjs "$probe/leaf.pem" "$probe/leaf.key" &
fixture=$!
curl --silent --show-error --fail --retry 8 --retry-all-errors --retry-delay 1 --cacert "$probe/ca.pem" https://127.0.0.1:47891/health >/dev/null
xcodebuild -quiet -project "$probe/PolarisPairingCheck.xcodeproj" -scheme Pairing -configuration Debug \
  -destination "platform=iOS Simulator,id=$device" -parallel-testing-enabled NO -collect-test-diagnostics never \
  -derivedDataPath "$probe/build" test
