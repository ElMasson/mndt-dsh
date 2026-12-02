-- The memory base's schema (memory phase 1; A1 note of 27/11, validated; C's review of #189).
-- Applied once, by mndt_owner, in the one-shot migration container (deploy/memory/migrate.mjs).
--
-- Every row carries its scope (scope_kind, scope_id, both NOT NULL): a row without a
-- scope does not exist; absence never means shared (TEL-791). A company row carries
-- its audience (min_role, domains). The base holds the scopes itself (FORCE ROW LEVEL
-- SECURITY): mndt_app reads and writes only what the settings of its transaction name
-- (mndt.actor, mndt.groups, mndt.agent, mndt.role, mndt.domains); an empty or absent
-- setting reads nothing. mndt_owner is held by the same rules, with no policy: it reads
-- nothing. The erasure alone goes round them, through one function owned by
-- mndt_eraser, which sees of a note its id, the note that replaced it and its date.

CREATE FUNCTION role_rank(role text) RETURNS int LANGUAGE sql IMMUTABLE SET search_path = memory, pg_temp AS $$
  SELECT CASE role WHEN 'viewer' THEN 1 WHEN 'operator' THEN 2 WHEN 'admin' THEN 3 WHEN 'owner' THEN 4 END
$$;

CREATE FUNCTION setting_list(name text) RETURNS text[] LANGUAGE sql STABLE SET search_path = memory, pg_temp AS $$
  SELECT coalesce(string_to_array(nullif(current_setting(name, true), ''), ','), '{}')
$$;

-- Whether the reader of this transaction may read a row of this scope and audience.
CREATE FUNCTION readable(kind text, id text, min_role text, domains text[]) RETURNS boolean LANGUAGE sql STABLE SET search_path = memory, pg_temp AS $$
  SELECT (CASE kind
    WHEN 'person' THEN id = nullif(current_setting('mndt.actor', true), '')
    WHEN 'group' THEN id = ANY (setting_list('mndt.groups'))
    WHEN 'agent' THEN id = nullif(current_setting('mndt.agent', true), '')
    WHEN 'company' THEN role_rank(nullif(current_setting('mndt.role', true), '')) >= role_rank(min_role)
      AND (cardinality(domains) = 0 OR domains && setting_list('mndt.domains'))
    ELSE false
  END) IS TRUE
$$;

-- Whether the writer of this transaction may write it: readable to them, in their own
-- name, and a company row never for a domain they do not have.
CREATE FUNCTION writable(kind text, id text, min_role text, domains text[], author text) RETURNS boolean LANGUAGE sql STABLE SET search_path = memory, pg_temp AS $$
  SELECT readable(kind, id, min_role, domains)
    AND author = nullif(current_setting('mndt.actor', true), '')
    AND (kind <> 'company' OR domains <@ setting_list('mndt.domains'))
$$;

CREATE TABLE note (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  scope_kind text NOT NULL CHECK (scope_kind IN ('person', 'group', 'company', 'agent')),
  scope_id text NOT NULL CHECK (scope_id <> '' AND position(',' IN scope_id) = 0),
  min_role text NOT NULL DEFAULT 'viewer' CHECK (min_role IN ('viewer', 'operator', 'admin', 'owner')),
  domains text[] NOT NULL DEFAULT '{}',
  kind text NOT NULL CHECK (kind IN ('fact', 'decision', 'preference')),
  text text NOT NULL CHECK (text <> ''),
  source jsonb,
  created_by text NOT NULL CHECK (created_by <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_to timestamptz,
  superseded_by text REFERENCES note (id) CHECK (superseded_by <> id),
  search tsvector GENERATED ALWAYS AS (to_tsvector('french', text)) STORED,
  embedding vector,
  -- An audience is a company row's alone.
  CHECK (scope_kind = 'company' OR (min_role = 'viewer' AND cardinality(domains) = 0))
);
CREATE INDEX note_scope ON note (scope_kind, scope_id);
CREATE INDEX note_search ON note USING gin (search);
CREATE INDEX note_superseded ON note (superseded_by);

CREATE TABLE episode (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  scope_kind text NOT NULL CHECK (scope_kind IN ('person', 'group', 'company', 'agent')),
  scope_id text NOT NULL CHECK (scope_id <> '' AND position(',' IN scope_id) = 0),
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
  scope_id text NOT NULL CHECK (scope_id <> '' AND position(',' IN scope_id) = 0),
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
  scope_id text NOT NULL CHECK (scope_id <> '' AND position(',' IN scope_id) = 0),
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

-- A note is invalidated, never rewritten: its validity alone changes (the cards of
-- memory PR 3), by whoever may write it, and only once (the trigger below).
CREATE POLICY note_invalidate ON note FOR UPDATE TO mndt_app
  USING (writable(scope_kind, scope_id, min_role, domains, created_by))
  WITH CHECK (writable(scope_kind, scope_id, min_role, domains, created_by));
GRANT UPDATE (valid_to, superseded_by) ON note TO mndt_app;
-- A note is written without its end of validity nor its replacement (both set by an
-- update, under the trigger below): no insert can name a note it does not read.
REVOKE INSERT ON note FROM mndt_app;
GRANT INSERT (id, scope_kind, scope_id, min_role, domains, kind, text, source, created_by, created_at) ON note TO mndt_app;

CREATE FUNCTION note_validity_once() RETURNS trigger LANGUAGE plpgsql SET search_path = memory, pg_temp AS $$
BEGIN
  IF (OLD.valid_to IS NOT NULL AND NEW.valid_to IS DISTINCT FROM OLD.valid_to)
    OR (OLD.superseded_by IS NOT NULL AND NEW.superseded_by IS DISTINCT FROM OLD.superseded_by) THEN
    RAISE EXCEPTION 'a note''s end of validity is set once' USING ERRCODE = 'MN002';
  END IF;
  -- The note that replaces it must be one the writer reads (this query is under its
  -- row security): a note absent and a note unreadable give the same answer, so an
  -- update never reveals that a note it cannot read exists (C on #189).
  IF NEW.superseded_by IS NOT NULL AND OLD.superseded_by IS NULL
    AND NOT EXISTS (SELECT 1 FROM note WHERE id = NEW.superseded_by) THEN
    RAISE EXCEPTION 'no such note' USING ERRCODE = 'MN003';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER note_validity_once BEFORE UPDATE ON note FOR EACH ROW EXECUTE FUNCTION note_validity_once();

-- An edge names entities and an episode the writer reads (this query is under its row
-- security): absent and unreadable give the same answer, so an insert never reveals that
-- a row it cannot read exists (C on #189). entity and episode point to nothing.
CREATE FUNCTION edge_ends_readable() RETURNS trigger LANGUAGE plpgsql SET search_path = memory, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM entity WHERE id = NEW.from_entity)
    OR NOT EXISTS (SELECT 1 FROM entity WHERE id = NEW.to_entity)
    OR NOT EXISTS (SELECT 1 FROM episode WHERE id = NEW.episode_id) THEN
    RAISE EXCEPTION 'no such entity or episode' USING ERRCODE = 'MN003';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER edge_ends_readable BEFORE INSERT ON edge FOR EACH ROW EXECUTE FUNCTION edge_ends_readable();

-- The erasures: an owner's, of any note (RGPD), its whole chain of replacements;
-- their ids and dates kept, never their content. Read by an owner alone.
CREATE TABLE erasure (
  note_id text PRIMARY KEY,
  note_created_at timestamptz NOT NULL,
  erased_by text NOT NULL,
  erased_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE erasure ENABLE ROW LEVEL SECURITY;
ALTER TABLE erasure FORCE ROW LEVEL SECURITY;
CREATE POLICY erasure_read ON erasure FOR SELECT TO mndt_app USING (current_setting('mndt.role', true) = 'owner');
GRANT SELECT ON erasure TO mndt_app;

-- What mndt_eraser sees and does: never a note's content.
GRANT SELECT (id, superseded_by, created_at) ON note TO mndt_eraser;
GRANT DELETE ON note TO mndt_eraser;
GRANT SELECT, INSERT ON erasure TO mndt_eraser;

-- Whether an id was erased: no erased note comes back (a copy, a retry, a rollback replayed).
CREATE FUNCTION erased_id(target text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = memory, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM erasure WHERE note_id = target)
$$;
-- Its rights set while the owner still owns it, then given away (the grants follow it).
REVOKE ALL ON FUNCTION erased_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION erased_id(text) TO mndt_app;
ALTER FUNCTION erased_id(text) OWNER TO mndt_eraser;

CREATE FUNCTION note_not_erased() RETURNS trigger LANGUAGE plpgsql SET search_path = memory, pg_temp AS $$
BEGIN
  IF erased_id(NEW.id) THEN
    RAISE EXCEPTION 'this note was erased' USING ERRCODE = 'MN001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER note_not_erased BEFORE INSERT ON note FOR EACH ROW EXECUTE FUNCTION note_not_erased();

-- The erasure: an owner's (mndt.role) in their own name (mndt.actor), of any note,
-- read or not; the whole chain of notes that replaced one another, in one statement.
-- Returns how many notes went, never what they said.
CREATE FUNCTION erase_note(target text) RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = memory, pg_temp AS $$
DECLARE
  actor text := nullif(current_setting('mndt.actor', true), '');
  chain text[];
  more text[];
  gone int;
BEGIN
  IF current_setting('mndt.role', true) IS DISTINCT FROM 'owner' OR actor IS NULL THEN
    RAISE EXCEPTION 'an erasure is an owner''s' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM note WHERE id = target) THEN
    RETURN 0;
  END IF;
  chain := ARRAY[target];
  LOOP
    SELECT array_agg(DISTINCT x) INTO more FROM (
      SELECT id AS x FROM note WHERE superseded_by = ANY (chain)
      UNION
      SELECT superseded_by AS x FROM note WHERE id = ANY (chain) AND superseded_by IS NOT NULL
    ) linked WHERE x <> ALL (chain);
    EXIT WHEN more IS NULL;
    chain := chain || more;
  END LOOP;
  INSERT INTO erasure (note_id, note_created_at, erased_by)
    SELECT id, created_at, actor FROM note WHERE id = ANY (chain) ON CONFLICT (note_id) DO NOTHING;
  DELETE FROM note WHERE id = ANY (chain);
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END $$;
REVOKE ALL ON FUNCTION erase_note(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION erase_note(text) TO mndt_app;
ALTER FUNCTION erase_note(text) OWNER TO mndt_eraser;

-- The copy of state.json's notes, done once: its count and its fingerprint. No
-- personal content in it, hence no row security.
CREATE TABLE note_import (
  once boolean PRIMARY KEY DEFAULT true CHECK (once),
  at timestamptz NOT NULL DEFAULT now(),
  notes int NOT NULL,
  digest text NOT NULL
);
GRANT SELECT, INSERT ON note_import TO mndt_app;
GRANT SELECT ON migration TO mndt_app;

-- Ours alone (pgvector's live in this schema too): none is PUBLIC's, each granted by name.
REVOKE EXECUTE ON FUNCTION role_rank(text), setting_list(text), readable(text, text, text, text[]),
  writable(text, text, text, text[], text), note_validity_once(), note_not_erased(), edge_ends_readable() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION role_rank(text), setting_list(text), readable(text, text, text, text[]),
  writable(text, text, text, text[], text) TO mndt_app;
