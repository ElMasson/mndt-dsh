#!/bin/sh
# Back up the live workbench state, its automation registry and who holds which
# role: the role table (the members service's folder, beside the state) and the
# domains (the space's catalog and each member's), and the members' ledger of
# changes (changes.jsonl, copied as it is). Each JSON copy is validated
# before it replaces the previous one, written 600 (the roles name every member),
# and copies older than fourteen days are removed. Cron redirects the output to
# backup.log.
set -eu
umask 077

BACKUP_DIR=${MNDT_BACKUP_DIR:-/data/mndt/backups}
LIVE_DIR=${MNDT_LIVE_DIR:-/data/mndt/live}
MEMBERS_DIR=${MNDT_MEMBERS_DIR:-$(dirname "$LIVE_DIR")/members}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

mkdir -p "$BACKUP_DIR"
echo "$(date -u +%FT%TZ) debut"
for source_file in "$LIVE_DIR/state.json" "$LIVE_DIR/automations.json" "$MEMBERS_DIR/grants.json" \
  "$LIVE_DIR/domains.json" "$LIVE_DIR/member-domains.json"; do
  [ -f "$source_file" ] || continue
  name=$(basename "$source_file")
  target="$BACKUP_DIR/${name%.json}-$STAMP.json"
  cp "$source_file" "$target.part"
  chmod 600 "$target.part"
  if python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$target.part"; then
    mv "$target.part" "$target"
    echo "$(date -u +%FT%TZ) ok $target $(wc -c < "$target") octets"
  else
    rm -f "$target.part"
    echo "$(date -u +%FT%TZ) invalide $source_file" >&2
    exit 1
  fi
done
# The members service's ledger of changes (members/ledger.ts): copied whatever it holds,
# 600; a damaged line is said, never a reason to skip it (it is what erasing relies on).
if [ -f "$MEMBERS_DIR/changes.jsonl" ]; then
  target="$BACKUP_DIR/changes-$STAMP.jsonl"
  cp "$MEMBERS_DIR/changes.jsonl" "$target.part"
  chmod 600 "$target.part"
  mv "$target.part" "$target"
  damaged=$(python3 -c '
import json, sys
lines = open(sys.argv[1], encoding="utf-8").read().split("\n")[:-1]
bad = 0
for line in lines:
    if not line.strip():
        continue
    try:
        json.loads(line)
    except ValueError:
        bad += 1
print(bad)' "$target")
  echo "$(date -u +%FT%TZ) ok $target $(wc -c < "$target") octets, $damaged ligne(s) illisible(s)"
fi
for name in state automations grants domains member-domains; do
  find "$BACKUP_DIR" -name "$name-*.json" -type f -mtime +14 -delete
done
find "$BACKUP_DIR" -name "changes-*.jsonl" -type f -mtime +14 -delete
echo "$(date -u +%FT%TZ) fin"
