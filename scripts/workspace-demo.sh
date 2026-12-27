#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

: "${PESTILENCE_BIN:?Set PESTILENCE_BIN to the v1.3.0 control-plane binary}"
: "${TRAEFIK_BIN:?Set TRAEFIK_BIN to a Traefik v3 binary}"
: "${SCARAB_VERIFY_BIN:?Set SCARAB_VERIFY_BIN to the scarab verify-assertion binary}"

work=$(mktemp -d "$PWD/.workspace-demo.XXXXXX")
export TOWN_DEMO_DIR="$work"
pg_bin=${PG_BIN:-$(pg_config --bindir)}
share=()
if [[ -n ${PG_SHARE:-} ]]; then share=(-L "$PG_SHARE"); fi
port=$(node --input-type=module -e '
  import { createServer } from "node:net";
  const listener = createServer().listen(0, "127.0.0.1", () => {
    console.log(listener.address().port);
    listener.close();
  });')

printf 'Disposable demo data: %s\n' "$work"
"$pg_bin/initdb" -D "$work/postgres" "${share[@]}" -U demo_admin --auth=trust --no-locale --encoding=UTF8 > "$work/initdb.log"
"$pg_bin/pg_ctl" -D "$work/postgres" -l "$work/postgres.log" \
  -o "-h 127.0.0.1 -p $port -c unix_socket_directories=''" -w start
trap '"$pg_bin/pg_ctl" -D "$work/postgres" -m fast -w stop' EXIT
export TOWN_DEMO_PG_PORT="$port"
psql="$pg_bin/psql"
unset PGSERVICE PGSERVICEFILE PGHOSTADDR PGPASSFILE PGPASSWORD PGOPTIONS
admin="postgresql://demo_admin@127.0.0.1:$port"
"$psql" --no-psqlrc "$admin/postgres?sslmode=disable" -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE town_runtime LOGIN;
CREATE ROLE pestilence_runtime LOGIN;
CREATE DATABASE town;
CREATE DATABASE pestilence OWNER pestilence_runtime;
REVOKE CONNECT ON DATABASE town, pestilence FROM PUBLIC;
GRANT CONNECT ON DATABASE town TO town_runtime;
SQL
for migration in db/migrations/*.sql db/tests/accounts.sql; do
  "$psql" --no-psqlrc "$admin/town?sslmode=disable" -v ON_ERROR_STOP=1 -f "$migration"
done
"$psql" --no-psqlrc "$admin/town?sslmode=disable" -v ON_ERROR_STOP=1 <<'SQL'
GRANT USAGE ON SCHEMA public TO town_runtime;
GRANT SELECT ON oauth_credentials, active_sessions, active_memberships TO town_runtime;
GRANT SELECT (id, disabled_at), UPDATE (created_at) ON users TO town_runtime;
GRANT INSERT (token_digest, user_id, expires_at, login, display_name),
      SELECT (token_digest, user_id), DELETE ON sessions TO town_runtime;
SQL
node --test src/server/workspaceDemo.test.ts
