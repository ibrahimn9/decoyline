-- The job queue (graphile-worker) has its own tables, which the api can't touch. It asks for work
-- through functions like this one, so it can't start a job we didn't foresee.

CREATE FUNCTION request_source_read(source uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM public.sources WHERE id = source) THEN
    RAISE EXCEPTION 'no such source' USING ERRCODE = 'no_data_found';
  END IF;
  -- One waiting reading for each source, and never two at once.
  PERFORM graphile_worker.add_job(
    'read_source',
    json_build_object('source_id', source),
    queue_name => 'source:' || source,
    job_key => 'read:' || source,
    max_attempts => 3);
END $$;

REVOKE ALL ON FUNCTION request_source_read(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION request_source_read(uuid) TO decoyline_api, decoyline_worker;
-- Trigger functions can't be called, but nobody needs this right either.
REVOKE ALL ON FUNCTION refuse_change() FROM PUBLIC;
