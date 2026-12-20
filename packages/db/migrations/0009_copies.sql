-- Giving out copies, ending them, and withdrawing a refresh (LLD 1 and LLD 5 §3 and §4).

ALTER TABLE copies
  -- The worker deletes what these name, so the api must never be able to name anything else.
  ADD CONSTRAINT database_is_a_copy CHECK (database_name ~ '^dl_c_[a-z0-9]{12}$'),
  ADD CONSTRAINT login_is_its_own CHECK (login_name = 'dl_u_' || substr(database_name, 6)),
  -- Anything else could be a password, which would then be in our database.
  ADD CONSTRAINT verifier_is_a_hash CHECK (password_verifier ~ '^SCRAM-SHA-256\$[0-9]+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$'),
  ADD COLUMN reset_requested_at timestamptz,  -- the old one works until the new one is ready
  ADD COLUMN why text,                        -- it was closed or failed. Ours, never a value
  ADD COLUMN ended_at timestamptz;
CREATE INDEX copies_by_owner ON copies (source_id, owner_id) WHERE state IN ('requested', 'ready');

ALTER TABLE refreshes ADD COLUMN withdrawn_reason text;

-- Everything about a copy is asked for through the functions below, which keep to the limits.
REVOKE INSERT (source_id, refresh_id, owner_id, token_id, shared, name, database_name, login_name,
               password_verifier, expires_at),
       UPDATE (shared, expires_at)
  ON copies FROM decoyline_api;
GRANT SELECT (reset_requested_at, why, ended_at) ON copies TO decoyline_api;

-- A limit of one source. What isn't a sensible number counts as not set.
CREATE FUNCTION limit_of(settings jsonb, name text, usual integer, most integer) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(settings -> name) = 'number' AND (settings ->> name)::numeric > 0
              THEN least(ceil((settings ->> name)::numeric), most)::integer ELSE usual END
$$;

-- SQLSTATEs of ours: DL001 no checked refresh, DL002 too many copies, DL003 outside the limits.

CREATE FUNCTION request_copy(
  source uuid, owner uuid, token uuid, copy_name text, is_shared boolean, until timestamptz,
  verifier text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  limits jsonb;
  suffix text := substr(replace(gen_random_uuid()::text, '-', ''), 1, 12);
  ends timestamptz;
  copy uuid;
BEGIN
  SELECT s.settings INTO limits FROM public.sources s WHERE s.id = source;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such source' USING ERRCODE = 'no_data_found';
  END IF;
  IF NOT EXISTS (SELECT FROM public.refreshes r
                 WHERE r.source_id = source AND r.state = 'released') THEN
    RAISE EXCEPTION 'no checked refresh' USING ERRCODE = 'DL001';
  END IF;
  -- Two requests of one person count each other.
  PERFORM pg_advisory_xact_lock(hashtextextended('copies:' || coalesce(owner, token)::text, 0));
  IF (SELECT count(*) FROM public.copies c
      WHERE c.source_id = source AND c.state IN ('requested', 'ready')
        AND (c.owner_id = owner OR c.token_id = token))
     >= public.limit_of(limits, 'copies', 3, 1000) THEN
    RAISE EXCEPTION 'too many copies' USING ERRCODE = 'DL002';
  END IF;
  ends := coalesce(until, now() + make_interval(days => public.limit_of(limits, 'days', 7, 365)));
  IF ends <= now()
     OR ends > now() + make_interval(days => public.limit_of(limits, 'most_days', 30, 365)) THEN
    RAISE EXCEPTION 'outside the limits' USING ERRCODE = 'DL003';
  END IF;
  INSERT INTO public.copies (source_id, owner_id, token_id, shared, name, database_name,
                             login_name, password_verifier, expires_at)
    VALUES (source, owner, token, is_shared, copy_name, 'dl_c_' || suffix, 'dl_u_' || suffix,
            verifier, ends)
    RETURNING id INTO copy;
  PERFORM public.add_copy_job(copy);
  RETURN copy;
END $$;

-- One clone at a time for each source, and so for each master. A job fails only when the worker
-- stops in the middle of it, and then starts over.
CREATE FUNCTION add_copy_job(copy uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM graphile_worker.add_job(
    'make_copy',
    json_build_object('copy_id', c.id),
    queue_name => 'copies:' || c.source_id,
    job_key => 'copy:' || c.id,
    max_attempts => 10)
  FROM public.copies c WHERE c.id = copy;
END $$;

-- Wakes the worker up: it closes and deletes whatever our tables say has ended.
CREATE FUNCTION add_tidy_job() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM graphile_worker.add_job('tidy', job_key => 'tidy', max_attempts => 3);
END $$;

CREATE FUNCTION request_copy_reset(copy uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  source uuid;
BEGIN
  UPDATE public.copies c SET reset_requested_at = now()
    WHERE c.id = copy AND c.state = 'ready' AND c.expires_at > now()
    RETURNING c.source_id INTO source;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such copy in use' USING ERRCODE = 'no_data_found';
  END IF;
  IF NOT EXISTS (SELECT FROM public.refreshes r
                 WHERE r.source_id = source AND r.state = 'released') THEN
    RAISE EXCEPTION 'no checked refresh' USING ERRCODE = 'DL001';
  END IF;
  PERFORM public.add_copy_job(copy);
END $$;

-- The worker puts the new hash on the account and erases it here.
CREATE FUNCTION request_copy_password(copy uuid, verifier text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.copies c SET password_verifier = verifier
    WHERE c.id = copy AND c.state IN ('requested', 'ready') AND verifier IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such copy in use' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM public.add_copy_job(copy);
END $$;

-- What is NULL stays as it is. No extension goes past the limit, counted from the first day.
CREATE FUNCTION change_copy(copy uuid, new_name text, is_shared boolean, until timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  latest timestamptz;
BEGIN
  SELECT c.created_at + make_interval(days => public.limit_of(s.settings, 'most_days', 30, 365))
    INTO latest FROM public.copies c JOIN public.sources s ON s.id = c.source_id
    WHERE c.id = copy AND c.state IN ('requested', 'ready') AND c.expires_at > now() FOR UPDATE OF c;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such copy in use' USING ERRCODE = 'no_data_found';
  END IF;
  IF until <= now() OR until > latest THEN
    RAISE EXCEPTION 'outside the limits' USING ERRCODE = 'DL003';
  END IF;
  UPDATE public.copies c
    SET name = coalesce(new_name, c.name), shared = coalesce(is_shared, c.shared),
        expires_at = coalesce(until, c.expires_at)
    WHERE c.id = copy;
END $$;

-- Its database and its account go within seconds.
CREATE FUNCTION request_copy_delete(copy uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.copies c SET state = 'expired', password_verifier = NULL
    WHERE c.id = copy AND c.state IN ('requested', 'ready', 'closed', 'failed');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such copy' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM public.add_tidy_job();
END $$;

-- FR-CHK-08 and BR-44. Waits for a clone that is just being handed out, for seconds: after this,
-- no copy of this refresh can open any more.
CREATE FUNCTION request_withdraw(refresh uuid, reason text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  closed integer;
BEGIN
  UPDATE public.refreshes r SET state = 'withdrawn', withdrawn_reason = reason
    WHERE r.id = refresh AND r.state IN ('released', 'retired') AND trim(reason) <> '';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'this refresh was never released' USING ERRCODE = 'no_data_found';
  END IF;
  UPDATE public.copies c
    SET state = 'closed', expires_at = now() + interval '7 days', reset_requested_at = NULL,
        password_verifier = NULL,
        why = 'The refresh it was made from was withdrawn: it may hold personal data.'
    WHERE c.refresh_id = refresh AND c.state IN ('ready', 'closed');
  GET DIAGNOSTICS closed = ROW_COUNT;
  PERFORM public.add_tidy_job();
  RETURN closed;
END $$;

REVOKE ALL ON FUNCTION limit_of(jsonb, text, integer, integer), add_copy_job(uuid), add_tidy_job(),
  request_copy(uuid, uuid, uuid, text, boolean, timestamptz, text), request_copy_reset(uuid),
  request_copy_password(uuid, text), change_copy(uuid, text, boolean, timestamptz),
  request_copy_delete(uuid), request_withdraw(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION request_copy(uuid, uuid, uuid, text, boolean, timestamptz, text),
  request_copy_reset(uuid), request_copy_password(uuid, text),
  change_copy(uuid, text, boolean, timestamptz), request_copy_delete(uuid),
  request_withdraw(uuid, text) TO decoyline_api;
-- After a person is disabled (M6), so that their copies close at once.
GRANT EXECUTE ON FUNCTION add_tidy_job() TO decoyline_api;
