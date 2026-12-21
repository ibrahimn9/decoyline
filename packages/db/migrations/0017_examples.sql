-- How each kind of fake looks in a column (ADR-027): {"email": "nadia…@example.com"}. The worker
-- makes them from an invented value, with a key that everybody can read.
ALTER TABLE source_columns
  ADD COLUMN examples jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(examples) = 'object');
