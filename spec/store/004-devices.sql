-- remote access: this host's identity, the devices paired with it, and pairings not yet redeemed.
CREATE TABLE host (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  scopes TEXT NOT NULL,
  public_key TEXT NOT NULL,
  thumbprint TEXT NOT NULL UNIQUE,
  platform TEXT,
  paired_via TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE pairings (
  hash TEXT PRIMARY KEY,
  scopes TEXT NOT NULL,
  label TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
