CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  profile_dir TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(provider, label)
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  agent TEXT NOT NULL,
  account_id TEXT,
  repo_path TEXT,
  worktree_path TEXT NOT NULL,
  branch TEXT,
  base_ref TEXT,
  status TEXT NOT NULL,
  attention TEXT,
  done INTEGER NOT NULL DEFAULT 0,
  agent_session_id TEXT,
  pid INTEGER,
  exit_code INTEGER,
  prompt TEXT,
  parent_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_activity_at INTEGER,
  cols INTEGER NOT NULL DEFAULT 120,
  rows INTEGER NOT NULL DEFAULT 32,
  meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX sessions_repo ON sessions(repo_path);
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX events_session ON events(session_id, id);
