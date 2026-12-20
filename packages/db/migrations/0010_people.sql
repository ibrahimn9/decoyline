-- Signing in (LLD 6, ADR-026). The first admin has no email until they use their invitation.

ALTER TABLE people
  ALTER COLUMN email DROP NOT NULL,
  ADD CONSTRAINT email_before_password CHECK (email IS NOT NULL OR password_hash IS NULL);

CREATE INDEX sessions_by_person ON sessions (person_id);
CREATE INDEX invitations_by_person ON invitations (person_id);
