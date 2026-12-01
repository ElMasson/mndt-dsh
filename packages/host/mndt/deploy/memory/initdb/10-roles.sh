#!/usr/bin/env bash
# The memory base's two roles, at its first start only (docker-entrypoint-initdb.d),
# their passwords read from the files the compose mounts, never from the environment:
# - mndt_owner: owns the schema, applies the migrations (the API, at its start);
#   no superuser, no role creation, subject to the row security it declares (FORCE);
# - mndt_app: everything else; neither superuser nor BYPASSRLS, owns no table.
# The superuser (POSTGRES_USER) is the base's alone: its password is in no other container.
set -euo pipefail
owner=$(cat /run/secrets/mndt-memory-owner)
app=$(cat /run/secrets/mndt-memory-app)
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v owner_password="$owner" -v app_password="$app" <<'SQL'
CREATE ROLE mndt_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD :'owner_password';
CREATE ROLE mndt_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT PASSWORD :'app_password';
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA memory AUTHORIZATION mndt_owner;
-- pgvector needs its creator to be the superuser: made here, used by the owner's tables (embeddings, phase 2).
CREATE EXTENSION IF NOT EXISTS vector SCHEMA memory;
GRANT USAGE ON SCHEMA memory TO mndt_app;
GRANT CONNECT ON DATABASE mndt TO mndt_owner, mndt_app;
ALTER ROLE mndt_owner SET search_path = memory;
ALTER ROLE mndt_app SET search_path = memory;
SQL
