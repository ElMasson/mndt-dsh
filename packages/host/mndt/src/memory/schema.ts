/**
 * The memory base's schema (ninth jump, memory phase 1; A1 note of 27/11, validated).
 *
 * Every row carries its scope (`scope_kind`, `scope_id`, both NOT NULL): a row
 * without a scope does not exist; absence never means shared (TEL-791). A
 * company row carries its audience (`min_role`, `domains`). The base holds the
 * scopes itself (FORCE ROW LEVEL SECURITY): the application's role reads and
 * writes only what the settings of its transaction name (`mndt.actor`,
 * `mndt.groups`, `mndt.agent`, `mndt.role`, `mndt.domains`), and an empty or
 * absent setting reads nothing. The owner, which applies these migrations, is
 * held by the same rules and has no policy of its own: it reads nothing.
 */

/** One migration: applied once, in order, by the owner, at the API's start. */
export interface MemoryMigration {
  readonly version: number
  readonly sql: string
}

/** The settings of a transaction, as the policies read them: one place, so that no policy reads another name. */
const SETTING = (name: 'actor' | 'groups' | 'agent' | 'role' | 'domains'): string => `nullif(current_setting('mndt.${name}', true), '')`

export const MEMORY_MIGRATIONS: readonly MemoryMigration[] = [
  {
    version: 1,
    sql: `
CREATE FUNCTION rank(role text) RETURNS int LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE role WHEN 'viewer' THEN 1 WHEN 'operator' THEN 2 WHEN 'admin' THEN 3 WHEN 'owner' THEN 4 END
$$;

CREATE FUNCTION setting_list(name text) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT coalesce(string_to_array(nullif(current_setting(name, true), ''), ','), '{}')
$$;

-- Whether the reader of this transaction may read a row of this scope and audience.
CREATE FUNCTION readable(kind text, id text, min_role text, domains text[]) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT (CASE kind
    WHEN 'person' THEN id = ${SETTING('actor')}
    WHEN 'group' THEN id = ANY (setting_list('mndt.groups'))
    WHEN 'agent' THEN id = ${SETTING('agent')}
    WHEN 'company' THEN rank(${SETTING('role')}) >= rank(min_role)
      AND (cardinality(domains) = 0 OR domains && setting_list('mndt.domains'))
    ELSE false
  END) IS TRUE
$$;

-- Whether the writer of this transaction may write it: readable to them, in their own name, and
-- a company row never for a domain they do not have.
CREATE FUNCTION writable(kind text, id text, min_role text, domains text[], author text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT readable(kind, id, min_role, domains)
    AND author = ${SETTING('actor')}
    AND (kind <> 'company' OR domains <@ setting_list('mndt.domains'))
$$;

CREATE TABLE note (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  scope_kind text NOT NULL CHECK (scope_kind IN ('person', 'group', 'company', 'agent')),
  scope_id text NOT NULL CHECK (scope_id <> ''),
  min_role text NOT NULL DEFAULT 'viewer' CHECK (min_role IN ('viewer', 'operator', 'admin', 'owner')),
  domains text[] NOT NULL DEFAULT '{}',
  kind text NOT NULL CHECK (kind IN ('fact', 'decision', 'preference')),
  text text NOT NULL CHECK (text <> ''),
  source jsonb,
  created_by text NOT NULL CHECK (created_by <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_to timestamptz,
  superseded_by text REFERENCES note (id),
  search tsvector GENERATED ALWAYS AS (to_tsvector('french', text)) STORED,
  embedding vector,
  -- An audience is a company row's alone.
  CHECK (scope_kind = 'company' OR (min_role = 'viewer' AND cardinality(domains) = 0))
);
CREATE INDEX note_scope ON note (scope_kind, scope_id);
CREATE INDEX note_search ON note USING gin (search);

CREATE TABLE episode (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  scope_kind text NOT NULL CHECK (scope_kind IN ('person', 'group', 'company', 'agent')),
  scope_id text NOT NULL CHECK (scope_id <> ''),
  min_role text NOT NULL DEFAULT 'viewer' CHECK (min_role IN ('viewer', 'operator', 'admin', 'owner')),
  domains text[] NOT NULL DEFAULT '{}',
  kind text NOT NULL CHECK (kind IN ('message', 'mail', 'call', 'mission')),
  ref text NOT NULL,
  at timestamptz NOT NULL,
  digest text,
  created_by text NOT NULL CHECK (created_by <> ''),
  CHECK (scope_kind = 'company' OR (min_role = 'viewer' AND cardinality(domains) = 0))
);

CREATE TABLE entity (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  scope_kind text NOT NULL CHECK (scope_kind IN ('person', 'group', 'company', 'agent')),
  scope_id text NOT NULL CHECK (scope_id <> ''),
  min_role text NOT NULL DEFAULT 'viewer' CHECK (min_role IN ('viewer', 'operator', 'admin', 'owner')),
  domains text[] NOT NULL DEFAULT '{}',
  type text NOT NULL,
  name text NOT NULL,
  attrs jsonb NOT NULL DEFAULT '{}',
  embedding vector,
  created_by text NOT NULL CHECK (created_by <> ''),
  CHECK (scope_kind = 'company' OR (min_role = 'viewer' AND cardinality(domains) = 0))
);

CREATE TABLE edge (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  scope_kind text NOT NULL CHECK (scope_kind IN ('person', 'group', 'company', 'agent')),
  scope_id text NOT NULL CHECK (scope_id <> ''),
  min_role text NOT NULL DEFAULT 'viewer' CHECK (min_role IN ('viewer', 'operator', 'admin', 'owner')),
  domains text[] NOT NULL DEFAULT '{}',
  from_entity text NOT NULL REFERENCES entity (id),
  to_entity text NOT NULL REFERENCES entity (id),
  relation text NOT NULL,
  valid_from timestamptz,
  valid_to timestamptz,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz,
  episode_id text NOT NULL REFERENCES episode (id),
  confidence real,
  created_by text NOT NULL CHECK (created_by <> ''),
  CHECK (scope_kind = 'company' OR (min_role = 'viewer' AND cardinality(domains) = 0))
);

-- The erasures (owner only): their ids and dates, never their content; replayed after a restore.
CREATE TABLE erasure (
  note_id text PRIMARY KEY,
  erased_by text NOT NULL,
  erased_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['note', 'episode', 'entity', 'edge'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT TO mndt_app USING (readable(scope_kind, scope_id, min_role, domains))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT TO mndt_app WITH CHECK (writable(scope_kind, scope_id, min_role, domains, created_by))', t || '_write', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO mndt_app', t);
  END LOOP;
END $$;

-- A note is invalidated, never rewritten: its validity alone changes, by whoever may write it.
CREATE POLICY note_invalidate ON note FOR UPDATE TO mndt_app
  USING (writable(scope_kind, scope_id, min_role, domains, created_by))
  WITH CHECK (writable(scope_kind, scope_id, min_role, domains, created_by));
GRANT UPDATE (valid_to, superseded_by) ON note TO mndt_app;

-- The erasure: an owner's, of a note they can read.
CREATE POLICY note_erase ON note FOR DELETE TO mndt_app
  USING (${SETTING('role')} = 'owner' AND readable(scope_kind, scope_id, min_role, domains));
GRANT DELETE ON note TO mndt_app;
ALTER TABLE erasure ENABLE ROW LEVEL SECURITY;
ALTER TABLE erasure FORCE ROW LEVEL SECURITY;
CREATE POLICY erasure_write ON erasure FOR INSERT TO mndt_app WITH CHECK (${SETTING('role')} = 'owner' AND erased_by = ${SETTING('actor')});
CREATE POLICY erasure_read ON erasure FOR SELECT TO mndt_app USING (${SETTING('role')} = 'owner');
GRANT SELECT, INSERT ON erasure TO mndt_app;
`,
  },
]
