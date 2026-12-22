CREATE TABLE envelope_requests (
  request_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  envelope_id TEXT NOT NULL UNIQUE REFERENCES envelopes(id)
);
