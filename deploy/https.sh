#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p run tls

gateway() {
    nginx -p "$PWD/" -c nginx/store.conf -e stderr "$@"
}

case "${1:-start}" in
    start|check|reload)
        cert=tls/admin.store.test.pem
        key=tls/admin.store.test-key.pem
        if [ ! -e "$cert" ] && [ ! -e "$key" ]; then
            mkcert -cert-file "$cert" -key-file "$key" admin.store.test
        fi
        gateway -t
        case "${1:-start}" in
            start) gateway ;;
            reload) gateway -s reload ;;
        esac
        ;;
    stop) gateway -s quit ;;
    *) echo "Usage: $0 [start|check|reload|stop]" >&2; exit 2 ;;
esac
