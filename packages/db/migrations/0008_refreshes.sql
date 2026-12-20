-- Running refreshes (LLD 1 and LLD 5).

-- BR-39: why words that are also somebody's name may be in this kept column.
ALTER TABLE column_rules
  ADD COLUMN name_hits_reason text,
  ADD CONSTRAINT name_hits_only_in_kept CHECK (name_hits_reason IS NULL OR state = 'kept');

-- BR-16: a version holds every decision, as it was. The keys of rows that are always included
-- stay sealed and apart, because the api may read the rest.
ALTER TABLE rule_versions ADD COLUMN sealed_always_include bytea;
REVOKE SELECT, INSERT ON rule_versions FROM decoyline_api;
REVOKE INSERT ON rule_versions FROM decoyline_worker;
GRANT SELECT (source_id, version, rules, created_by, created_at) ON rule_versions TO decoyline_api;

ALTER TABLE refreshes
  ADD COLUMN step text,                     -- of those in LLD 5 §1, for the progress (FR-REF-03)
  ADD COLUMN cancel_requested_at timestamptz;
CREATE INDEX refreshes_by_source ON refreshes (source_id, id DESC);

-- Refreshes are asked for through the functions below only.
REVOKE INSERT (source_id, rules_version, started_by) ON refreshes FROM decoyline_api;
REVOKE INSERT ON refreshes FROM decoyline_worker;

-- Every decision that shapes a copy, as it is now; NULL if no slice was chosen. Always in the
-- same order, so that two versions can be compared. A column or an object that is gone has no say.
CREATE FUNCTION current_rules(source uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object(
    'rootTableId', s.root_table_id,
    'root', jsonb_build_object('schema', t.schema_name, 'name', t.table_name),
    'share', s.share,
    'rowLimit', s.row_limit,
    'language', o.settings -> 'language',
    'country', o.settings -> 'country',
    'columns', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'schema', ct.schema_name, 'table', ct.table_name, 'column', c.column_name,
        'state', r.state, 'maskKind', r.mask_kind, 'options', r.options, 'forType', r.for_type,
        'explained', coalesce(r.reason, '') <> '', 'allowsNames', r.name_hits_reason IS NOT NULL
      ) ORDER BY c.id), '[]')
      FROM public.column_rules r
      JOIN public.source_columns c ON c.id = r.column_id
      JOIN public.source_tables ct ON ct.id = c.table_id
      WHERE ct.source_id = source AND c.gone_at IS NULL AND ct.gone_at IS NULL),
    -- Links with a decision, and all links a reviewer added.
    'links', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'child', jsonb_build_object('schema', c.schema_name, 'name', c.table_name),
        'parent', jsonb_build_object('schema', p.schema_name, 'name', p.table_name),
        'childColumns', l.child_columns, 'parentColumns', l.parent_columns,
        'onlyWhen', l.only_when, 'declared', l.declared, 'mode', r.mode
      ) ORDER BY l.id), '[]')
      FROM public.source_links l
      JOIN public.source_tables c ON c.id = l.child_table_id
      JOIN public.source_tables p ON p.id = l.parent_table_id
      LEFT JOIN public.link_rules r ON r.link_id = l.id
      WHERE l.source_id = source AND (NOT l.declared OR r.mode IS NOT NULL)),
    'objects', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'kind', b.kind, 'identity', b.identity, 'keep', r.keep,
        'forPrint', encode(r.for_print, 'hex')
      ) ORDER BY b.id), '[]')
      FROM public.object_rules r JOIN public.source_objects b ON b.id = r.object_id
      WHERE b.source_id = source))
  FROM public.slice_rules s
  JOIN public.source_tables t ON t.id = s.root_table_id
  JOIN public.sources o ON o.id = s.source_id
  WHERE s.source_id = source
$$;

-- Freezes the rules and asks for a refresh. `person` is NULL for a schedule.
CREATE FUNCTION request_refresh(source uuid, person uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  latest public.rule_versions;
  rules_now jsonb;
  sealed_now bytea;
  waiting integer;
  refresh uuid;
BEGIN
  -- Two requests never make the same version.
  PERFORM FROM public.sources s WHERE s.id = source FOR UPDATE;
  rules_now := public.current_rules(source);
  IF rules_now IS NULL THEN
    RAISE EXCEPTION 'no slice was chosen for this source' USING ERRCODE = 'no_data_found';
  END IF;
  SELECT s.sealed_always_include INTO sealed_now
    FROM public.slice_rules s WHERE s.source_id = source;
  SELECT * INTO latest FROM public.rule_versions v
    WHERE v.source_id = source ORDER BY v.version DESC LIMIT 1;
  IF latest.version IS NULL OR latest.rules IS DISTINCT FROM rules_now
     OR latest.sealed_always_include IS DISTINCT FROM sealed_now THEN
    INSERT INTO public.rule_versions (source_id, version, rules, sealed_always_include, created_by)
      VALUES (source, coalesce(latest.version, 0) + 1, rules_now, sealed_now, person)
      RETURNING * INTO latest;
  END IF;
  SELECT count(*) INTO waiting
    FROM public.column_rules r
    JOIN public.source_columns c ON c.id = r.column_id
    JOIN public.source_tables t ON t.id = c.table_id
    WHERE t.source_id = source AND r.state = 'needs_review' AND c.gone_at IS NULL
      AND t.gone_at IS NULL AND NOT c.generated AND c.problem IS NULL;
  -- The index one_running_refresh refuses a second one.
  INSERT INTO public.refreshes (source_id, rules_version, started_by, waiting_columns)
    VALUES (source, latest.version, person, waiting) RETURNING id INTO refresh;
  PERFORM graphile_worker.add_job(
    'refresh',
    json_build_object('refresh_id', refresh),
    queue_name => 'source:' || source,
    job_key => 'refresh:' || refresh,
    max_attempts => 3);
  RETURN refresh;
END $$;

-- One that waits is cancelled now. One that runs is stopped by the worker, within seconds.
CREATE FUNCTION request_refresh_cancel(refresh uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.refreshes r
    SET cancel_requested_at = coalesce(r.cancel_requested_at, now()),
        state = CASE r.state WHEN 'queued' THEN 'cancelled' ELSE r.state END,
        finished_at = CASE r.state WHEN 'queued' THEN now() ELSE r.finished_at END
    WHERE r.id = refresh AND r.state IN ('queued', 'reading', 'building', 'checking');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'this refresh is not running' USING ERRCODE = 'no_data_found';
  END IF;
END $$;

REVOKE ALL ON FUNCTION current_rules(uuid), request_refresh(uuid, uuid),
  request_refresh_cancel(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION current_rules(uuid) TO decoyline_worker;
GRANT EXECUTE ON FUNCTION request_refresh(uuid, uuid) TO decoyline_api, decoyline_worker;
GRANT EXECUTE ON FUNCTION request_refresh_cancel(uuid) TO decoyline_api;
