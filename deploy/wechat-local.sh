#!/bin/sh
# Local notification service only. Keep the existing Store API and AI listener on 9443.
set -eu
umask 077
cd "$(dirname "$0")/../server"
build="$PWD/../deploy/run/wechat-iam-build"
case "${1:-}" in
  build)
    # Build from the sibling checkout without replacing the jar used by 9443.
    mkdir -p "$build/target"
    work=$(mktemp -d "${TMPDIR:-/tmp}/store-wechat-iam.XXXXXXXX")
    trap 'rm -rf "$work"' EXIT
    cp -R ../../iam-center/server/pom.xml ../../iam-center/server/src "$work/"
    (cd "$work" && mvn -Dmaven.test.skip=true package)
    cp "$work/target/iam-center-0.0.1-SNAPSHOT.jar" "$build/target/"
    ;;
  iam)
    client=$(node --env-file=.env.local -e 'process.stdout.write(require("./dist/config/env.schema").clientId.parse(process.env.IAM_MINI_CLIENT_ID))')
    cd ../../iam-center/server
    tls="$PWD/../deploy/tls/store-local"
    openssl verify -CAfile "$tls/ca.pem" -purpose sslclient "$tls/store-worker.pem"
    fingerprint=$(openssl x509 -in "$tls/store-worker.pem" -noout -fingerprint -sha256 | cut -d= -f2 | tr -d ':' | tr A-F a-f)
    exec java -jar "$build/target/iam-center-0.0.1-SNAPSHOT.jar" --spring.profiles.active=local \
      --server.address=127.0.0.1 --server.port=9444 --server.forward-headers-strategy=none \
      --server.ssl.enabled=true --server.ssl.client-auth=need \
      "--server.ssl.certificate=file:$tls/server.pem" "--server.ssl.certificate-private-key=file:$tls/server.key" \
      "--server.ssl.trust-certificate=file:$tls/ca.pem" \
      '--iam.internal.services[0].service-id=store-worker' \
      '--iam.internal.services[0].product-code=STORE_COPILOT' \
      "--iam.internal.services[0].certificate-sha256=$fingerprint" \
      '--iam.internal.services[0].sources[0]=127.0.0.1/32' \
      --iam.internal.verify.per-minute.store-worker=120 \
      "--iam.internal.wechat.store-worker.token.clients[0]=$client" \
      --iam.internal.wechat.store-worker.token.per-minute=30 \
      "--iam.internal.wechat.store-worker.recipient.clients[0]=$client" \
      --iam.internal.wechat.store-worker.recipient.per-minute=360
    ;;
  worker)
    export IAM_MEMBERS_URL=https://127.0.0.1:9444
    exec node --use-system-ca dist/worker.js --notifications
    ;;
  *) echo "Usage: sh deploy/wechat-local.sh build|iam|worker" >&2; exit 2 ;;
esac
