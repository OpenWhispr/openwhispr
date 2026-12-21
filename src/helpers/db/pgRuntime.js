// SQLite semantics, expressed as Postgres functions.
//
// The app's SQL was written against SQLite and is translated statement by
// statement (see sqliteDialect.js). Translation can rename a call, but it
// cannot give Postgres SQLite's date arithmetic, its JSON table functions or
// its loose `hex(randomblob(4))` idioms. Those live here: one bootstrap script
// run on every connect, cheap because every object is CREATE OR REPLACE.
//
// Timestamps are the load-bearing part. SQLite stores DATETIME as text and the
// app parses it as text everywhere (see dbTimestamp.js), so the Postgres schema
// keeps those columns TEXT and these functions reproduce SQLite's exact
// 'YYYY-MM-DD HH:MM:SS' rendering in UTC. A timestamptz column would hand the
// driver Date objects and quietly change every comparison in the app.

const BOOTSTRAP_SQL = `
-- ---------------------------------------------------------------- time ----

-- SQLite accepts 'now', ISO-8601 with or without a zone, and its own
-- 'YYYY-MM-DD HH:MM:SS'. A string with no zone is UTC, matching SQLite's
-- reading of its own stored timestamps. Anything unparseable is NULL, as it is
-- in SQLite, so a bad row filters out instead of failing the statement.
CREATE OR REPLACE FUNCTION ow_parse_time(value text) RETURNS timestamptz
LANGUAGE plpgsql STABLE AS $fn$
DECLARE trimmed text;
BEGIN
  IF value IS NULL THEN RETURN NULL; END IF;
  trimmed := btrim(value);
  IF trimmed = '' THEN RETURN NULL; END IF;
  IF lower(trimmed) = 'now' THEN RETURN now(); END IF;
  IF trimmed ~ '(Z|z|[+-][0-9]{2}:?[0-9]{2})$' THEN
    RETURN trimmed::timestamptz;
  END IF;
  RETURN (trimmed::timestamp) AT TIME ZONE 'UTC';
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$fn$;

-- SQLite's modifier list, limited to the forms this app actually uses:
-- '+N unit' / '-N unit', 'start of <day|month|year>', 'utc', 'localtime'.
-- 'localtime' re-anchors the instant so that rendering it as UTC prints local
-- wall-clock time, which is what SQLite's date(x, 'localtime') returns.
CREATE OR REPLACE FUNCTION ow_apply_modifiers(ts timestamptz, mods text[])
RETURNS timestamptz LANGUAGE plpgsql STABLE AS $fn$
DECLARE m text; cleaned text; amount text; unit text;
BEGIN
  IF ts IS NULL THEN RETURN NULL; END IF;
  IF mods IS NULL THEN RETURN ts; END IF;
  FOREACH m IN ARRAY mods LOOP
    CONTINUE WHEN m IS NULL;
    cleaned := lower(btrim(m));
    CONTINUE WHEN cleaned = '';
    IF cleaned = 'utc' THEN
      CONTINUE;
    ELSIF cleaned = 'localtime' THEN
      ts := (ts AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'UTC';
    ELSIF cleaned LIKE 'start of %' THEN
      unit := btrim(substr(cleaned, 10));
      IF unit NOT IN ('day', 'month', 'year') THEN
        RAISE EXCEPTION 'unsupported SQLite modifier: %', m;
      END IF;
      ts := date_trunc(unit, ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    ELSIF cleaned ~ '^[+-]?[0-9.]+ +[a-z]+s?$' THEN
      amount := split_part(cleaned, ' ', 1);
      unit := split_part(cleaned, ' ', 2);
      ts := ts + (amount || ' ' || unit)::interval;
    ELSE
      RAISE EXCEPTION 'unsupported SQLite modifier: %', m;
    END IF;
  END LOOP;
  RETURN ts;
END;
$fn$;

CREATE OR REPLACE FUNCTION ow_time_value(args text[]) RETURNS timestamptz
LANGUAGE sql STABLE AS $fn$
  SELECT ow_apply_modifiers(
    ow_parse_time(COALESCE(args[1], 'now')),
    CASE WHEN array_length(args, 1) > 1 THEN args[2:] ELSE NULL END)
$fn$;

CREATE OR REPLACE FUNCTION ow_datetime(VARIADIC args text[]) RETURNS text
LANGUAGE sql STABLE AS $fn$
  SELECT to_char(ow_time_value(args) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
$fn$;

CREATE OR REPLACE FUNCTION ow_date(VARIADIC args text[]) RETURNS text
LANGUAGE sql STABLE AS $fn$
  SELECT to_char(ow_time_value(args) AT TIME ZONE 'UTC', 'YYYY-MM-DD')
$fn$;

CREATE OR REPLACE FUNCTION ow_time(VARIADIC args text[]) RETURNS text
LANGUAGE sql STABLE AS $fn$
  SELECT to_char(ow_time_value(args) AT TIME ZONE 'UTC', 'HH24:MI:SS')
$fn$;

CREATE OR REPLACE FUNCTION ow_julianday(VARIADIC args text[]) RETURNS double precision
LANGUAGE sql STABLE AS $fn$
  SELECT extract(epoch FROM ow_time_value(args)) / 86400.0 + 2440587.5
$fn$;

-- SQLite's strftime codes, translated to to_char patterns. %f is SQLite's
-- "SS.SSS" fractional-seconds field, not a bare fraction.
CREATE OR REPLACE FUNCTION ow_strftime(fmt text, VARIADIC args text[]) RETURNS text
LANGUAGE plpgsql STABLE AS $fn$
DECLARE ts timestamp; out_text text := ''; i int := 1; ch text; code text;
BEGIN
  ts := ow_time_value(args) AT TIME ZONE 'UTC';
  IF ts IS NULL OR fmt IS NULL THEN RETURN NULL; END IF;
  WHILE i <= length(fmt) LOOP
    ch := substr(fmt, i, 1);
    IF ch = '%' AND i < length(fmt) THEN
      code := substr(fmt, i + 1, 1);
      out_text := out_text || CASE code
        WHEN 'Y' THEN to_char(ts, 'YYYY')
        WHEN 'm' THEN to_char(ts, 'MM')
        WHEN 'd' THEN to_char(ts, 'DD')
        WHEN 'H' THEN to_char(ts, 'HH24')
        WHEN 'M' THEN to_char(ts, 'MI')
        WHEN 'S' THEN to_char(ts, 'SS')
        WHEN 'f' THEN to_char(ts, 'SS.MS')
        WHEN 'j' THEN to_char(ts, 'DDD')
        WHEN 'w' THEN to_char(ts, 'D')
        WHEN 's' THEN floor(extract(epoch FROM ts AT TIME ZONE 'UTC'))::text
        WHEN '%' THEN '%'
        ELSE '%' || code
      END;
      i := i + 2;
    ELSE
      out_text := out_text || ch;
      i := i + 1;
    END IF;
  END LOOP;
  RETURN out_text;
END;
$fn$;

-- SQLite's CURRENT_TIMESTAMP: UTC, no zone suffix, second precision.
CREATE OR REPLACE FUNCTION ow_now() RETURNS text
LANGUAGE sql STABLE AS $fn$
  SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
$fn$;

-- --------------------------------------------------------------- random ----

CREATE OR REPLACE FUNCTION ow_randomblob(len int) RETURNS bytea
LANGUAGE plpgsql VOLATILE AS $fn$
DECLARE out_bytes bytea; i int;
BEGIN
  IF len IS NULL OR len < 1 THEN RETURN ''::bytea; END IF;
  out_bytes := decode(repeat('00', len), 'hex');
  FOR i IN 0..len - 1 LOOP
    out_bytes := set_byte(out_bytes, i, floor(random() * 256)::int);
  END LOOP;
  RETURN out_bytes;
END;
$fn$;

-- SQLite's random() is a signed 64-bit integer.
CREATE OR REPLACE FUNCTION ow_random() RETURNS bigint
LANGUAGE sql VOLATILE AS $fn$
  SELECT (floor(random() * 9223372036854775806)::bigint - 4611686018427387903)
$fn$;

-- ------------------------------------------------------------- scalars ----

-- SQLite's hex() upper-cases; the app lower()s the result back down, so the
-- case matters only if someone compares the raw value.
CREATE OR REPLACE FUNCTION ow_hex(value bytea) RETURNS text
LANGUAGE sql IMMUTABLE AS $fn$ SELECT upper(encode(value, 'hex')) $fn$;

CREATE OR REPLACE FUNCTION ow_hex(value text) RETURNS text
LANGUAGE sql IMMUTABLE AS $fn$ SELECT upper(encode(convert_to(value, 'UTF8'), 'hex')) $fn$;

-- SQLite counts a negative start from the right-hand end of the string, which
-- is how the analytics query reads a timezone sign off a timestamp. Postgres
-- reads a negative start as a position before the string and returns nothing,
-- so substr() is translated to this.
-- The offsets are bigint so that SQLite arithmetic such as
-- abs(random()) % 4 + 1 resolves without an explicit cast; Postgres widens an
-- int argument to reach it, but will not narrow a bigint one.
CREATE OR REPLACE FUNCTION ow_substr(value text, start bigint, span bigint) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $fn$
DECLARE first bigint; width bigint;
BEGIN
  IF value IS NULL OR start IS NULL OR span IS NULL THEN RETURN NULL; END IF;
  first := start;
  IF first < 0 THEN first := length(value) + first + 1; END IF;
  width := span;
  IF width < 0 THEN
    -- abs(span) characters ending just before the start position.
    width := LEAST(-width, GREATEST(first - 1, 0));
    first := first + span;
  END IF;
  IF first < 1 THEN
    width := width + first - 1;
    first := 1;
  END IF;
  IF width <= 0 THEN RETURN ''; END IF;
  RETURN substr(value, first::int, width::int);
END;
$fn$;

CREATE OR REPLACE FUNCTION ow_substr(value text, start bigint) RETURNS text
LANGUAGE sql IMMUTABLE AS $fn$
  SELECT ow_substr(value, start, (length(value) + 1)::bigint)
$fn$;

-- 1-based, 0 when absent, like SQLite's instr().
CREATE OR REPLACE FUNCTION ow_instr(haystack text, needle text) RETURNS int
LANGUAGE sql IMMUTABLE AS $fn$ SELECT COALESCE(position(needle IN haystack), 0) $fn$;

-- SQLite's total() is sum() that returns 0.0 rather than NULL.
CREATE OR REPLACE AGGREGATE ow_total(double precision) (
  SFUNC = float8pl, STYPE = double precision, INITCOND = '0'
);

-- SQLite sums booleans as 0/1; Postgres has no sum(boolean). Wrapping the
-- argument lets one translation serve every argument type, with overload
-- resolution picking the right conversion.
CREATE OR REPLACE FUNCTION ow_num(value boolean) RETURNS int
LANGUAGE sql IMMUTABLE AS $fn$ SELECT CASE WHEN value THEN 1 ELSE 0 END $fn$;

CREATE OR REPLACE FUNCTION ow_num(value bigint) RETURNS bigint
LANGUAGE sql IMMUTABLE AS $fn$ SELECT value $fn$;

CREATE OR REPLACE FUNCTION ow_num(value double precision) RETURNS double precision
LANGUAGE sql IMMUTABLE AS $fn$ SELECT value $fn$;

CREATE OR REPLACE FUNCTION ow_num(value numeric) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $fn$ SELECT value $fn$;

-- SQLite reads a leading number out of a string and calls the rest zero.
CREATE OR REPLACE FUNCTION ow_num(value text) RETURNS double precision
LANGUAGE sql IMMUTABLE AS $fn$
  SELECT COALESCE((substring(btrim(value) from '^[+-]?[0-9]*\.?[0-9]+'))::double precision, 0)
$fn$;

-- ----------------------------------------------------------------- json ----

-- SQLite's 1/0 is a boolean here: every caller uses it as a condition, and
-- Postgres will not take an integer where it wants one.
CREATE OR REPLACE FUNCTION ow_json_valid(doc text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $fn$
DECLARE parsed jsonb;
BEGIN
  IF doc IS NULL THEN RETURN false; END IF;
  parsed := doc::jsonb;
  RETURN true;
EXCEPTION WHEN others THEN
  RETURN false;
END;
$fn$;

CREATE OR REPLACE FUNCTION ow_json_array_length(doc text) RETURNS int
LANGUAGE plpgsql IMMUTABLE AS $fn$
BEGIN
  IF doc IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_array_length(doc::jsonb);
EXCEPTION WHEN others THEN
  RETURN 0;
END;
$fn$;

-- SQLite reads a '$.a.b' path; Postgres wants a key list. The value comes back
-- the way SQLite's ->> renders it, which means an unquoted string and 1/0 for
-- a JSON boolean.
CREATE OR REPLACE FUNCTION ow_json_path(doc text, path text) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $fn$
DECLARE keys text[];
BEGIN
  IF doc IS NULL OR path IS NULL THEN RETURN NULL; END IF;
  IF btrim(path) IN ('$', '') THEN RETURN doc::jsonb; END IF;
  keys := string_to_array(regexp_replace(btrim(path), '^\\$\\.?', ''), '.');
  RETURN (doc::jsonb) #> keys;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$fn$;

CREATE OR REPLACE FUNCTION ow_json_extract(doc text, path text) RETURNS text
LANGUAGE sql IMMUTABLE AS $fn$
  SELECT CASE jsonb_typeof(ow_json_path(doc, path))
    WHEN 'string' THEN ow_json_path(doc, path) #>> '{}'
    WHEN 'boolean' THEN CASE WHEN ow_json_path(doc, path) = 'true'::jsonb THEN '1' ELSE '0' END
    WHEN 'null' THEN NULL
    ELSE ow_json_path(doc, path)::text
  END
$fn$;

-- SQLite's json_type vocabulary, which differs from jsonb_typeof: it splits
-- booleans into 'true'/'false' and numbers into 'integer'/'real'.
CREATE OR REPLACE FUNCTION ow_json_type(doc text, path text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $fn$
DECLARE parsed jsonb; kind text;
BEGIN
  parsed := ow_json_path(doc, path);
  IF parsed IS NULL THEN RETURN NULL; END IF;
  kind := jsonb_typeof(parsed);
  RETURN CASE kind
    WHEN 'string' THEN 'text'
    WHEN 'number' THEN CASE WHEN (parsed::text ~ '^-?[0-9]+$') THEN 'integer' ELSE 'real' END
    WHEN 'boolean' THEN CASE WHEN parsed = 'true'::jsonb THEN 'true' ELSE 'false' END
    ELSE kind
  END;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$fn$;

CREATE OR REPLACE FUNCTION ow_json_type(doc text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $fn$
DECLARE parsed jsonb; kind text;
BEGIN
  IF doc IS NULL THEN RETURN NULL; END IF;
  parsed := doc::jsonb;
  kind := jsonb_typeof(parsed);
  RETURN CASE kind
    WHEN 'string' THEN 'text'
    WHEN 'number' THEN CASE WHEN (parsed::text ~ '^-?[0-9]+$') THEN 'integer' ELSE 'real' END
    WHEN 'boolean' THEN CASE WHEN parsed = 'true'::jsonb THEN 'true' ELSE 'false' END
    ELSE kind
  END;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$fn$;

-- json_each over an array, which is the only shape the app passes. Values come
-- back as text; the translator casts the compared column to match.
CREATE OR REPLACE FUNCTION ow_json_each(doc text)
RETURNS TABLE(key bigint, value text, type text)
LANGUAGE sql IMMUTABLE AS $fn$
  SELECT (ordinality - 1)::bigint,
         CASE WHEN jsonb_typeof(element) = 'string'
              THEN element #>> '{}' ELSE element::text END,
         jsonb_typeof(element)
  FROM jsonb_array_elements(COALESCE(doc, '[]')::jsonb) WITH ORDINALITY AS t(element, ordinality)
$fn$;

-- SQLite lets a grouped query select a column it did not group by, taking it
-- from an arbitrary row of the group. Postgres refuses, so those columns are
-- wrapped in this: it picks one value per group without splitting groups the
-- way adding the column to GROUP BY would. (Postgres 16's any_value, written
-- out so older servers work too.)
CREATE OR REPLACE FUNCTION ow_keep_first(state anyelement, value anyelement)
RETURNS anyelement LANGUAGE sql IMMUTABLE AS $fn$ SELECT COALESCE(state, value) $fn$;

DO $setup$
BEGIN
  CREATE AGGREGATE ow_any_value(anyelement) (SFUNC = ow_keep_first, STYPE = anyelement);
EXCEPTION WHEN duplicate_function THEN
  NULL;
END;
$setup$;

-- ------------------------------------------------- app-defined functions ----

-- better-sqlite3 registers these per connection with db.function(); Postgres
-- gets them once, here. foldKey() in database.js and lower() must agree on
-- 'École', which they do: both fold the full Unicode range.
CREATE OR REPLACE FUNCTION fold_key(value text) RETURNS text
LANGUAGE sql IMMUTABLE AS $fn$ SELECT lower(value) $fn$;

CREATE OR REPLACE FUNCTION mobile_google_event_id(link text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $fn$
DECLARE ref jsonb;
BEGIN
  IF link IS NULL OR ltrim(link) NOT LIKE '{%' THEN RETURN NULL; END IF;
  ref := link::jsonb;
  IF (ref ->> 'provider') IN ('google_calendar', 'google')
     AND jsonb_typeof(ref -> 'calendarId') = 'string' AND (ref ->> 'calendarId') <> ''
     AND jsonb_typeof(ref -> 'eventId') = 'string' AND (ref ->> 'eventId') <> '' THEN
    RETURN ref ->> 'eventId';
  END IF;
  RETURN NULL;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$fn$;

-- ------------------------------------------------------ full-text search ----

-- buildNoteSearchQuery() emits FTS5 syntax: '"term"* "other"*', meaning every
-- term, each a prefix match. Rewritten here into the equivalent tsquery rather
-- than in JS, so note search keeps one query builder across both backends.
CREATE OR REPLACE FUNCTION ow_fts_query(match_text text) RETURNS tsquery
LANGUAGE plpgsql IMMUTABLE AS $fn$
DECLARE term text; lexemes text[] := '{}'; built text;
BEGIN
  IF match_text IS NULL OR btrim(match_text) = '' THEN RETURN NULL; END IF;
  FOR term IN
    SELECT (regexp_matches(match_text, '"((?:[^"]|"")*)"', 'g'))[1]
  LOOP
    term := replace(term, '""', '"');
    CONTINUE WHEN btrim(term) = '';
    lexemes := lexemes || (quote_literal(term) || ':*');
  END LOOP;
  IF array_length(lexemes, 1) IS NULL THEN RETURN NULL; END IF;
  built := array_to_string(lexemes, ' & ');
  RETURN to_tsquery('simple', built);
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$fn$;

CREATE OR REPLACE FUNCTION ow_fts_vector(VARIADIC parts text[]) RETURNS tsvector
LANGUAGE sql IMMUTABLE AS $fn$
  SELECT to_tsvector('simple', array_to_string(
    ARRAY(SELECT COALESCE(p, '') FROM unnest(parts) AS p), ' '))
$fn$;

-- ------------------------------------------------------------- identity ----

-- Inserting NULL into SQLite's INTEGER PRIMARY KEY asks for a generated
-- rowid; a Postgres identity column only generates when the column is left
-- out entirely, and rejects the NULL. Recovery paths insert a possibly-null
-- id, so fill it in here instead.
CREATE OR REPLACE FUNCTION ow_fill_identity() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE seq_name text;
BEGIN
  IF (to_jsonb(NEW) -> TG_ARGV[0]) <> 'null'::jsonb THEN RETURN NEW; END IF;
  seq_name := pg_get_serial_sequence(
    quote_ident(TG_TABLE_SCHEMA) || '.' || quote_ident(TG_TABLE_NAME), TG_ARGV[0]);
  IF seq_name IS NULL THEN RETURN NEW; END IF;
  RETURN jsonb_populate_record(
    NEW, jsonb_build_object(TG_ARGV[0], nextval(seq_name)));
END;
$fn$;

-- SQLite lets a row carry an explicit rowid into an AUTOINCREMENT table and
-- moves the counter past it; Postgres identity columns do not. Cloud pulls
-- insert explicit ids, so without this the next generated id collides.
CREATE OR REPLACE FUNCTION ow_bump_identity() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE seq_name text; new_id bigint; current_top bigint;
BEGIN
  seq_name := pg_get_serial_sequence(
    quote_ident(TG_TABLE_SCHEMA) || '.' || quote_ident(TG_TABLE_NAME), TG_ARGV[0]);
  IF seq_name IS NULL THEN RETURN NULL; END IF;
  new_id := (to_jsonb(NEW) ->> TG_ARGV[0])::bigint;
  IF new_id IS NULL THEN RETURN NULL; END IF;
  -- Only ever raise it. A copy that inserts ids out of order would otherwise
  -- leave the sequence wherever the last row happened to land.
  current_top := pg_sequence_last_value(seq_name::regclass);
  IF current_top IS NOT NULL AND current_top >= new_id THEN RETURN NULL; END IF;
  PERFORM setval(seq_name, new_id, true);
  RETURN NULL;
END;
$fn$;

-- ------------------------------------------------- schema-level metadata ----

-- PRAGMA user_version drives the app's migration ladder. Postgres has no such
-- counter, so it gets a one-row table.
CREATE TABLE IF NOT EXISTS ow_schema_meta (
  key text PRIMARY KEY,
  value bigint NOT NULL
);
INSERT INTO ow_schema_meta (key, value) VALUES ('user_version', 0)
ON CONFLICT (key) DO NOTHING;

-- The app reads its own schema back out of sqlite_master to decide whether an
-- old table still carries a UNIQUE it has since dropped. Postgres's catalogs
-- describe the same tables in a different dialect, so the original SQLite text
-- is kept verbatim as each statement is translated (see pgDatabase.js).
CREATE TABLE IF NOT EXISTS ow_sqlite_master (
  type text NOT NULL,
  name text NOT NULL,
  tbl_name text NOT NULL,
  sql text,
  PRIMARY KEY (type, name)
);

CREATE OR REPLACE VIEW sqlite_master AS
  SELECT type, name, tbl_name, sql FROM ow_sqlite_master;

-- AUTOINCREMENT counters live in sqlite_sequence, which one migration reads
-- and rewrites. Here that is a view over the identity sequences, writable
-- through setval.
CREATE OR REPLACE VIEW sqlite_sequence AS
  SELECT owner.relname::text AS name, s.last_value AS seq
    FROM pg_class seq_class
    JOIN pg_namespace n ON n.oid = seq_class.relnamespace
    JOIN pg_depend d ON d.objid = seq_class.oid AND d.deptype IN ('a', 'i')
    JOIN pg_class owner ON owner.oid = d.refobjid
    JOIN pg_sequences s
      ON s.schemaname = n.nspname AND s.sequencename = seq_class.relname
   WHERE seq_class.relkind = 'S' AND n.nspname = current_schema();

CREATE OR REPLACE FUNCTION ow_sqlite_sequence_write() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE target text; seq_name text;
BEGIN
  target := COALESCE(NEW.name, OLD.name);
  seq_name := pg_get_serial_sequence(quote_ident(current_schema()) || '.' || quote_ident(target), 'id');
  IF seq_name IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN
    PERFORM setval(seq_name, 1, false);
  ELSE
    PERFORM setval(seq_name, GREATEST(NEW.seq, 1), NEW.seq > 0);
  END IF;
  RETURN NULL;
END;
$fn$;

CREATE OR REPLACE TRIGGER ow_sqlite_sequence_insert INSTEAD OF INSERT ON sqlite_sequence
  FOR EACH ROW EXECUTE FUNCTION ow_sqlite_sequence_write();
CREATE OR REPLACE TRIGGER ow_sqlite_sequence_update INSTEAD OF UPDATE ON sqlite_sequence
  FOR EACH ROW EXECUTE FUNCTION ow_sqlite_sequence_write();
CREATE OR REPLACE TRIGGER ow_sqlite_sequence_delete INSTEAD OF DELETE ON sqlite_sequence
  FOR EACH ROW EXECUTE FUNCTION ow_sqlite_sequence_write();
`;

module.exports = { BOOTSTRAP_SQL };
