-- What a person can decide about masking, and changing the masking key (LLD 1 and LLD 4).

-- Empty until the source is read again, so nothing can be masked before that.
ALTER TABLE source_columns
  ADD COLUMN masks text[] NOT NULL DEFAULT '{}', -- kinds of fake that fit the type (FR-MSK-05)
  ADD COLUMN proposed_mask jsonb,                -- {"kind": …, "options": …}; NULL: no proposal
  ADD COLUMN json_paths jsonb;                   -- common paths only, never a value (ADR-021)

-- The number of the key to replace is part of the job, so running it twice changes the key once.
CREATE FUNCTION request_mask_key(source uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  current integer;
BEGIN
  SELECT s.mask_key_version INTO current FROM public.sources s WHERE s.id = source;
  IF current IS NULL THEN
    RAISE EXCEPTION 'no such source' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM graphile_worker.add_job(
    'change_mask_key',
    json_build_object('source_id', source, 'version', current),
    queue_name => 'source:' || source,
    job_key => 'mask_key:' || source,
    max_attempts => 3);
END $$;

REVOKE ALL ON FUNCTION request_mask_key(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION request_mask_key(uuid) TO decoyline_api;
