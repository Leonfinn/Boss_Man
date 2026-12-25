#!/usr/bin/env bash
# Runs the move guide's two database commands (mark the old copy as moved away, clear the mark) exactly as written in
# docs/21-move-to-new-host.md. By default a fake docker checks the arguments. MOVE_GUIDE_REAL=1 runs them against the
# db service of the shipped compose file, in a throwaway project (needs Docker; CI's host-steps job does this).
set -euo pipefail
cd "$(dirname "$0")/.."
guide=docs/21-move-to-new-host.md
fail() { echo "FAIL: $*" >&2; exit 1; }

# The one line inside a ```sh block of the guide that holds the given text.
guide_command() { # text
  local found
  found="$(awk -v want="$1" '/^```sh$/ {inblock=1; next} /^```/ {inblock=0} inblock && index($0, want)' "$guide")"
  [[ -n $found && $found != *$'\n'* ]] || fail "expected exactly one command holding \"$1\" in $guide, found: ${found:-none}"
  printf '%s' "$found"
}
mark="$(guide_command "insert into settings (key, value) select 'moved_away'")"
clear="$(guide_command "delete from settings where key = 'moved_away'")"

T="$(mktemp -d)"
real_project="" made_secrets=()
cleanup() {
  if [[ -n $real_project ]]; then
    docker compose down -v --remove-orphans || echo "could not remove the throwaway project $real_project" >&2
  fi
  local f
  for f in ${made_secrets[@]+"${made_secrets[@]}"}; do rm -f "$f"; done
  rm -rf "$T"
}
trap cleanup EXIT

if [[ ${MOVE_GUIDE_REAL:-} != 1 ]]; then
  mkdir -p "$T/bin"
  cat >"$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
printf '%s\0' "$@" >"${FAKE_ARGS:?}"
FAKE
  chmod +x "$T/bin/docker"
  check() { # label command sql
    local i args=() want=(compose exec -T db psql -U bossman bossman -v ON_ERROR_STOP=1 -c "$3")
    rm -f "$T/args"
    PATH="$T/bin:$PATH" FAKE_ARGS="$T/args" bash -c "$2" || fail "the $1 command did not run"
    [[ -f $T/args ]] || fail "the $1 command never called docker"
    mapfile -d '' args <"$T/args"
    ((${#args[@]} == ${#want[@]})) || fail "the $1 command passed ${#args[@]} arguments, expected ${#want[@]}: ${args[*]}"
    for i in "${!want[@]}"; do
      [[ ${args[i]} == "${want[i]}" ]] || fail "the $1 command, argument $i: ${args[i]} (expected ${want[i]})"
    done
  }
  check mark "$mark" "insert into settings (key, value) select 'moved_away', jsonb_build_object('systemIdentifier', system_identifier::text, 'markedAt', now()) from pg_control_system() on conflict (key) do update set value = excluded.value"
  check clear "$clear" "delete from settings where key = 'moved_away'"
  # The server must read the key the guide writes.
  grep -qF 'MOVED_AWAY_KEY = "moved_away"' apps/server/src/services/moved-away.ts || fail "the server no longer reads the key moved_away"
  echo "PASS: the move guide's two commands pass the expected arguments to docker"
  exit 0
fi

command -v docker >/dev/null || fail "MOVE_GUIDE_REAL=1 needs Docker"
export COMPOSE_PROJECT_NAME="bossman-move-guide-$$" COMPOSE_FILE="$PWD/docker-compose.yml" BOSSMAN_DATA="$T/data"
POSTGRES_PASSWORD="$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export POSTGRES_PASSWORD
for f in secrets/master.key secrets/runner-app-co.token; do
  if [[ ! -e $f ]]; then mkdir -p secrets; : >"$f"; made_secrets+=("$f"); fi
done
existing="$(docker compose ps -aq)"
[[ -z $existing ]] || fail "the project $COMPOSE_PROJECT_NAME already has containers; nothing was touched"
real_project="$COMPOSE_PROJECT_NAME"

docker compose up -d --wait db
# A new database answers on its local socket while it is still being set up; TCP opens only when it is ready.
ready=0
for _ in $(seq 60); do
  if docker compose exec -T db pg_isready -q -h 127.0.0.1 -U bossman -d bossman; then ready=1; break; fi
  sleep 1
done
((ready == 1)) || fail "the database did not become ready"

sql() { docker compose exec -T db psql -U bossman bossman -v ON_ERROR_STOP=1 -tAc "$1"; }
# The settings table as apps/server/drizzle/0003_scheduler.sql makes it.
sql 'CREATE TABLE "settings" ("key" text PRIMARY KEY NOT NULL, "value" jsonb NOT NULL)' >/dev/null

expect() { # command wanted-output
  local out
  out="$(bash -c "$1")" || fail "the command failed: $1"
  [[ $out == "$2" ]] || fail "expected $2, got: $out ($1)"
}
marked="select count(*) from settings where key = 'moved_away' and value->>'systemIdentifier' = (select system_identifier::text from pg_control_system()) and value->>'markedAt' is not null"
expect "$mark" "INSERT 0 1"
got="$(sql "$marked")"
[[ $got == 1 ]] || fail "the mark does not name this database cluster (rows: $got)"
expect "$mark" "INSERT 0 1"
expect "$clear" "DELETE 1"
got="$(sql "select count(*) from settings where key = 'moved_away'")"
[[ $got == 0 ]] || fail "the mark is still there after clearing it (rows: $got)"
expect "$clear" "DELETE 0"
echo "PASS: the move guide's two commands work against the shipped compose db service"
