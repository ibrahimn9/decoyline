-- A token may start a refresh (LLD 6 §2). Its refresh names the token, so that it isn't taken for
-- the schedule's, which names nobody (FR-HIS-01, ADR-026).
ALTER TABLE refreshes
  ADD COLUMN token_id uuid REFERENCES api_tokens,
  ADD CONSTRAINT started_by_one CHECK (started_by IS NULL OR token_id IS NULL);

-- As in 0008, with the token. Called with two arguments, it is the same as before.
DROP FUNCTION request_refresh(uuid, uuid);
CREATE FUNCTION request_refresh(source uuid, person uuid, token uuid DEFAULT NULL) RETURNS uuid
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
  INSERT INTO public.refreshes (source_id, rules_version, started_by, token_id, waiting_columns)
    VALUES (source, latest.version, person, token, waiting) RETURNING id INTO refresh;
  PERFORM graphile_worker.add_job(
    'refresh',
    json_build_object('refresh_id', refresh),
    queue_name => 'source:' || source,
    job_key => 'refresh:' || refresh,
    max_attempts => 3);
  RETURN refresh;
END $$;

REVOKE ALL ON FUNCTION request_refresh(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION request_refresh(uuid, uuid, uuid) TO decoyline_api, decoyline_worker;
