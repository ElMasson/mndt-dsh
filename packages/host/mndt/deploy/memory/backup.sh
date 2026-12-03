#!/bin/sh
# The memory's backups (memory phase 1, the tenth jump): a complete pg_dump of the
# base, at start then every 24 h, kept MNDT_MEMORY_BACKUP_DAYS days (1 to 30;
# default 7) and no longer: an erased note may live on in a backup until then,
# and no later (eraseRetentionDays, RGPD). As mndt_backup: BYPASSRLS to see every row
# (FORCE ROW LEVEL SECURITY holds the others), SELECT alone, its own password; never
# the superuser. --once: one backup now, then exit (the rollback, §13.11).
set -eu
# Every row of the base, erased notes included until the rotation: personal data (RGPD).
# Read by no one but this uid (999): the folder 0700, each dump 0600.
umask 077
dir=${MNDT_MEMORY_BACKUP_DIR:-/backups}
days=${MNDT_MEMORY_BACKUP_DAYS:-7}
case $days in ''|*[!0-9]*) days=7 ;; esac
if [ "$days" -lt 1 ] || [ "$days" -gt 30 ]; then days=7; fi
PGPASSWORD=$(cat "${MNDT_MEMORY_BACKUP_FILE:-/run/secrets/mndt-memory-backup}")
export PGPASSWORD
host=${MNDT_MEMORY_HOST:-memory-db}

once() {
  stamp=$(date -u +%Y-%m-%dT%H%M%SZ)
  part="$dir/mndt-$stamp.dump.part"
  if pg_dump -h "$host" -U mndt_backup -d mndt -Fc -f "$part"; then
    mv "$part" "$dir/mndt-$stamp.dump"
    echo "mndt memory backup: mndt-$stamp.dump written ($(wc -c < "$dir/mndt-$stamp.dump") bytes)"
  else
    rm -f "$part"
    echo "mndt memory backup: FAILED at $stamp (pg_dump)" >&2
    return 1
  fi
  # Kept $days days, and no longer: what an erasure leaves in a backup goes with it.
  find "$dir" -maxdepth 1 -name 'mndt-*.dump' -mmin +$((days * 1440)) -print -delete | sed 's/^/mndt memory backup: rotated out /'
  return 0
}

if [ "${1:-}" = "--once" ]; then once; exit $?; fi
# The base may start after: waited for, then a backup at start and every 24 h.
until pg_isready -h "$host" -U mndt_backup -d mndt >/dev/null 2>&1; do sleep 5; done
while true; do
  once || true
  sleep 86400
done
