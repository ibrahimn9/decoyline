-- Choosing rows and counting them before a refresh (LLD 1 and LLD 3).

-- Keys of rows that are always included can be personal. They are sealed as one value, for this
-- source and this table, and the api can write it but never read it back.
ALTER TABLE slice_rules
  DROP COLUMN always_include,
  ADD COLUMN sealed_always_include bytea,
  ADD COLUMN always_include_count integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT always_include_counted
    CHECK ((sealed_always_include IS NULL) = (always_include_count = 0)),
  ADD CONSTRAINT row_limit_positive CHECK (row_limit > 0);

REVOKE SELECT ON slice_rules FROM decoyline_api;
GRANT SELECT (source_id, root_table_id, share, always_include_count, row_limit)
  ON slice_rules TO decoyline_api;

ALTER TABLE plans ADD COLUMN finished_at timestamptz;
CREATE INDEX plans_by_source ON plans (source_id, id DESC);
CREATE UNIQUE INDEX one_waiting_plan ON plans (source_id) WHERE state = 'queued';
GRANT UPDATE (finished_at) ON plans TO decoyline_worker;

-- Asking for a plan adds its row and its job together, so there is no plan without a job.
REVOKE INSERT (source_id, state) ON plans FROM decoyline_api;

CREATE FUNCTION request_plan(source uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  plan uuid;
BEGIN
  IF NOT EXISTS (SELECT FROM public.slice_rules r WHERE r.source_id = source) THEN
    RAISE EXCEPTION 'no slice was chosen for this source' USING ERRCODE = 'no_data_found';
  END IF;
  -- One waiting plan for each source. A waiting one can start between the two statements.
  LOOP
    INSERT INTO public.plans (source_id, state) VALUES (source, 'queued')
    ON CONFLICT (source_id) WHERE state = 'queued' DO NOTHING RETURNING id INTO plan;
    EXIT WHEN plan IS NOT NULL;
    SELECT p.id INTO plan FROM public.plans p WHERE p.source_id = source AND p.state = 'queued';
    EXIT WHEN plan IS NOT NULL;
  END LOOP;
  -- Also for a plan that waits already: this starts a job again that had given up.
  PERFORM graphile_worker.add_job(
    'make_plan',
    json_build_object('plan_id', plan),
    queue_name => 'source:' || source,
    job_key => 'plan:' || plan,
    max_attempts => 3);
  RETURN plan;
END $$;

REVOKE ALL ON FUNCTION request_plan(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION request_plan(uuid) TO decoyline_api, decoyline_worker;
