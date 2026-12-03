#!/usr/bin/env bash
# The memory base's roles, at its first start only (docker-entrypoint-initdb.d),
# their passwords read from the files the compose mounts, never from the environment:
# - mndt_owner: owns the schema, applies the migrations (a one-shot container, the
#   only one that mounts its password: never the workbench); no superuser, no role
#   creation, subject to the row security it declares (FORCE);
# - mndt_app: everything else (the workbench); neither superuser nor BYPASSRLS, owns no table;
# - mndt_eraser: no login, never a password. It owns one function alone, the
#   erasure (an owner's, of any note, RGPD): it sees of a note only its id, the note
#   that replaced it and its date, never its content (column privileges);
# - mndt_backup: the daily pg_dump (memory-backup) alone: BYPASSRLS to see every row,
#   SELECT and nothing else, NOINHERIT, its own password file (C on #195).
# The superuser (POSTGRES_USER) is the base's alone: its password is in no other container.
set -euo pipefail
owner=$(cat /run/secrets/mndt-memory-owner)
app=$(cat /run/secrets/mndt-memory-app)
backup=$(cat /run/secrets/mndt-memory-backup)
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v owner_password="$owner" -v app_password="$app" -v backup_password="$backup" <<'SQL'
CREATE ROLE mndt_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD :'owner_password';
CREATE ROLE mndt_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT PASSWORD :'app_password';
CREATE ROLE mndt_eraser NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS NOREPLICATION NOINHERIT;
CREATE ROLE mndt_backup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS NOREPLICATION NOINHERIT PASSWORD :'backup_password';
-- The owner gives the erasure function to mndt_eraser (ALTER FUNCTION … OWNER TO): it must be
-- able to SET ROLE to it, never inherit its rights (no EXECUTE nor DELETE by membership).
GRANT mndt_eraser TO mndt_owner WITH INHERIT FALSE, SET TRUE;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON DATABASE mndt FROM PUBLIC;
CREATE SCHEMA memory AUTHORIZATION mndt_owner;
-- pgvector needs its creator to be the superuser: made here, used by the owner's tables (embeddings, phase 2).
CREATE EXTENSION IF NOT EXISTS vector SCHEMA memory;
GRANT USAGE ON SCHEMA memory TO mndt_app, mndt_eraser, mndt_backup;
-- So that the owner may give it the erasure function (no login: nothing else ever creates as it).
GRANT CREATE ON SCHEMA memory TO mndt_eraser;
-- No function of the schema is anyone's by default: each one granted by name (the migrations).
-- Global (a schema's default privileges can only add): no function the owner makes is PUBLIC's.
ALTER DEFAULT PRIVILEGES FOR ROLE mndt_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
GRANT CONNECT ON DATABASE mndt TO mndt_owner, mndt_app, mndt_backup;
-- Every table the migrations make is readable by the backups, and only readable.
ALTER DEFAULT PRIVILEGES FOR ROLE mndt_owner IN SCHEMA memory GRANT SELECT ON TABLES TO mndt_backup;
ALTER ROLE mndt_owner SET search_path = memory;
ALTER ROLE mndt_app SET search_path = memory;
SQL
