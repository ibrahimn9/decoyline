-- Removing a source (FR-SRC-07, ADR-026). The api asks; the worker deletes the copies and masters
-- first, then the source with everything that depends on it. History stays.

ALTER TABLE sources ADD COLUMN removing_at timestamptz;
GRANT SELECT (removing_at) ON sources TO decoyline_api;

CREATE FUNCTION request_source_removal(source uuid, by_person uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  source_name text;
BEGIN
  UPDATE public.sources s SET removing_at = now()
    WHERE s.id = source AND s.removing_at IS NULL RETURNING s.name INTO source_name;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such source' USING ERRCODE = 'no_data_found';
  END IF;
  -- The api no longer finds the source, so nothing new starts; the running refresh stops.
  -- A copy made in the meantime is dropped by tidying, which deletes databases it doesn't know.
  PERFORM public.request_refresh_cancel(r.id) FROM public.refreshes r
    WHERE r.source_id = source AND r.state IN ('queued', 'reading', 'building', 'checking');
  INSERT INTO public.history (source_id, person_id, action, subject)
    VALUES (source, by_person, 'source.removal_requested', source_name);
  PERFORM graphile_worker.add_job('remove_source', json_build_object('source_id', source),
                                  job_key => 'remove_source:' || source);
END $$;

REVOKE ALL ON FUNCTION request_source_removal(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION request_source_removal(uuid, uuid) TO decoyline_api;
