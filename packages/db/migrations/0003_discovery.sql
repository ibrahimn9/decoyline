-- What reading a source found, besides its tables (LLD 1 and LLD 2 §3).

ALTER TABLE sources
  ADD COLUMN read_error jsonb,                      -- why the last reading failed; NULL: it worked
  ADD COLUMN not_copied jsonb NOT NULL DEFAULT '[]';-- kind, name and reason of each (FR-SRC-04)

ALTER TABLE source_columns
  ADD COLUMN problem text;                          -- why it can only be left out, if so

-- A column's own history, also used to undo a decision (FR-COL-06).
CREATE INDEX history_by_column ON history ((details ->> 'column_id'), id DESC)
  WHERE details ? 'column_id';

GRANT SELECT (read_error, not_copied) ON sources TO decoyline_api;
GRANT UPDATE (read_error, not_copied) ON sources TO decoyline_worker;
