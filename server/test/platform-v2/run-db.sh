#!/usr/bin/env bash
# 从一次性空白实例运行，禁止使用环境中已有的数据库连接。
set -euo pipefail
cd "$(dirname "$0")/../.."
password=$(openssl rand -hex 24)
container=$(docker run --rm -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD="$password" -e POSTGRES_DB=store_v2_test postgres:16-alpine)
trap 'docker stop "$container" >/dev/null' EXIT
port=$(docker port "$container" 5432/tcp | cut -d: -f2)
for attempt in {1..60}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres -d store_v2_test >/dev/null; then break; fi
  sleep 0.5
done
function replicaSql() {
  docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d store_v2_test "$@"
}
test "$(replicaSql -Atc "SELECT count(*) FROM pg_tables WHERE schemaname='public'")" = 0
replicaSql <<SQL
CREATE ROLE store_seed_owner NOLOGIN;
CREATE ROLE rbac_runtime LOGIN PASSWORD '$password';
CREATE ROLE store_directory_sync LOGIN PASSWORD '$password';
SQL
endpoint="$password@127.0.0.1:$port/store_v2_test"
DATABASE_URL="postgresql://postgres:$endpoint" npm run prisma:deploy
replicaSql < prisma/platform-v2/install.sql
replicaSql < prisma/platform-v2/context.sql
replicaSql < prisma/platform-v2/business.sql
replicaSql < prisma/platform-v2/retire.sql
export DATABASE_URL="postgresql://rbac_runtime:$endpoint" DIRECTORY_TEST_URL="postgresql://store_directory_sync:$endpoint"
if [[ ${1:-} = --joint ]]; then
  bash test/platform-v2/joint/run.sh
  exit
fi
npm test -- --runInBand --testRegex 'platform-v2/.*\.it\.ts$'
