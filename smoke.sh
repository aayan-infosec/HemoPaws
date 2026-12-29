#!/bin/sh
set -eu
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export XDG_STATE_HOME=$tmp HEMOPAWS_SMOKE=1
./bin/HemoPaws
db=$tmp/hemopaws/desktop.db
test "$(sqlite3 "$db" 'SELECT count(*) FROM tasks WHERE done IS NOT NULL')" = 1
test "$(sqlite3 "$db" 'SELECT sum(seconds) FROM daily')" = 1
test "$(sqlite3 "$db" "SELECT count(*) FROM audit WHERE action LIKE '%private%'")" = 0
test "$(sqlite3 "$db" "SELECT count(*) FROM audit WHERE action='Focus completed'")" = 1
./bin/HemoPaws
test "$(sqlite3 "$db" 'SELECT sum(rounds) FROM daily')" = 2
test "$(sqlite3 "$db" 'PRAGMA integrity_check')" = ok
echo 'Passed native app, persistence, task, timer and audit checks'
