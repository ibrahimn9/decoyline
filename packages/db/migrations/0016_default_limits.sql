-- Default limits (ADR-026): an admin chooses them for every source that sets none. One row.
CREATE TABLE default_limits (
  only_row   boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  limits     jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(limits) = 'object'),
  changed_by uuid REFERENCES people,
  changed_at timestamptz
);
INSERT INTO default_limits DEFAULT VALUES;

GRANT SELECT, UPDATE (limits, changed_by, changed_at) ON default_limits TO decoyline_api;
GRANT SELECT ON default_limits TO decoyline_worker;

-- A source's own limit first, then the default, then the built-in value. Same rules as 0009.
CREATE OR REPLACE FUNCTION limit_of(settings jsonb, name text, usual integer, most integer)
RETURNS integer
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(v) = 'number' AND (v #>> '{}')::numeric > 0
              THEN least(ceil((v #>> '{}')::numeric), most)::integer ELSE usual END
  FROM (SELECT coalesce(settings -> name, (SELECT d.limits -> name FROM public.default_limits d))
          AS v) AS chosen
$$;
