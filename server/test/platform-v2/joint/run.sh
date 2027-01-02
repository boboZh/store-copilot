#!/usr/bin/env bash
# 由 run-db.sh --joint 调用，仅连接本轮创建的临时服务。
set -euo pipefail
umask 077
export STORE_SERVER="$PWD"
iam=../../iam-center/server
test -f "$iam/src/test/java/com/iam/token/SessionFixture.java"
test -f dist/main-v2.js
scratch=$(mktemp -d "${TMPDIR:-/tmp}/store-joint.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
export JOINT_TMP="$scratch"
cp -R "$iam/src" "$iam/pom.xml" "$scratch/"
cp test/platform-v2/joint/InvitationScenario.java "$scratch/src/test/java/com/iam/auth/"
cp test/platform-v2/joint/StoreCutoverIT.java "$scratch/src/test/java/com/iam/token/"
cd "$scratch"
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 1 -subj /CN=joint-test-ca 2>/dev/null
for role in server api directory worker; do
  openssl req -newkey rsa:2048 -nodes -keyout "$role.key" -out "$role.csr" -subj "/CN=store-$role" 2>/dev/null
  echo 'subjectAltName=IP:127.0.0.1' >extensions
  openssl x509 -req -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 -in "$role.csr" -out "$role.crt" -extfile extensions
  digest=$(openssl x509 -in "$role.crt" -outform DER | openssl dgst -sha256 -r | cut -d' ' -f1)
  export "FP_$role=$digest"
done
export NODE_EXTRA_CA_CERTS="$scratch/ca.crt"
mvn -o -q -Dtest=StoreCutoverIT test
