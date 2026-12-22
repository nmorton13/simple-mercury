-- Optional day of the month a goal's bill is due. Days past the end of a month mean its last day.
ALTER TABLE envelopes ADD COLUMN due_day INTEGER
  CHECK (due_day IS NULL OR (typeof(due_day) = 'integer' AND due_day BETWEEN 1 AND 31));
