-- Disabling a person (FR-USR-03, ADR-026): they can't sign in, their sessions end and their copies
-- close at once. Enabling them again doesn't reopen those copies.

CREATE FUNCTION disable_person(person uuid, by_person uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  closed integer;
BEGIN
  UPDATE public.people p SET disabled_at = now() WHERE p.id = person AND p.disabled_at IS NULL;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;
  DELETE FROM public.sessions s WHERE s.person_id = person;
  DELETE FROM public.invitations i WHERE i.person_id = person AND i.used_at IS NULL;
  -- One that isn't made yet would never be used.
  UPDATE public.copies c SET state = 'expired', password_verifier = NULL
    WHERE c.owner_id = person AND c.state = 'requested';
  UPDATE public.copies c
    SET state = 'closed', reset_requested_at = NULL, password_verifier = NULL,
        why = 'Its owner was disabled.'
    WHERE c.owner_id = person AND c.state = 'ready';
  GET DIAGNOSTICS closed = ROW_COUNT;
  INSERT INTO public.history (person_id, action, subject, details)
    SELECT by_person, 'person.disabled', p.name,
           jsonb_build_object('person_id', p.id, 'copies_closed', closed)
    FROM public.people p WHERE p.id = person;
  PERFORM public.add_tidy_job();
  RETURN closed;
END $$;

REVOKE ALL ON FUNCTION disable_person(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION disable_person(uuid, uuid) TO decoyline_api;

CREATE INDEX history_by_person ON history ((details ->> 'person_id'), id DESC)
  WHERE details ? 'person_id';
