PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
PRAGMA busy_timeout=3000;
-- Commit the schema as a unit, with one durable sync on a new profile.
BEGIN;
CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pending_hosts (project TEXT NOT NULL, url TEXT NOT NULL, credential TEXT NOT NULL, PRIMARY KEY(project,url));
CREATE TABLE IF NOT EXISTS pending_enrollments (fingerprint TEXT PRIMARY KEY, project TEXT NOT NULL, credential TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ui_preferences (scope TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (project TEXT, id TEXT, data TEXT NOT NULL, PRIMARY KEY(project,id));
CREATE TABLE IF NOT EXISTS deliveries (
  project TEXT, id TEXT, target TEXT, state TEXT, PRIMARY KEY(project,id,target)
);
CREATE INDEX IF NOT EXISTS by_target ON deliveries(project,target,state);
CREATE INDEX IF NOT EXISTS by_state ON deliveries(project,state);
CREATE INDEX IF NOT EXISTS message_order ON messages(project);
CREATE INDEX IF NOT EXISTS message_space ON messages(project,json_extract(data,'$.spaceId'));
CREATE INDEX IF NOT EXISTS message_thread ON messages(project,json_extract(data,'$.parentId'));
CREATE INDEX IF NOT EXISTS message_action ON messages(project,json_extract(data,'$.kind'),json_extract(data,'$.to'));

-- Side tables deliberately preserve the v0.1 messages & deliveries formats.
-- An operator or MCP client can lose the response after COMMIT. Keep
-- request identity local, separate from message bodies and relay frames.
CREATE TABLE IF NOT EXISTS send_requests (
  project TEXT, sender TEXT, keyHash TEXT, id TEXT NOT NULL,
  PRIMARY KEY(project,sender,keyHash)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS tool_reads(project TEXT,actor TEXT,at INTEGER,source TEXT,path TEXT,version TEXT,message TEXT,space TEXT);
CREATE INDEX IF NOT EXISTS actor_reads ON tool_reads(project,actor,at);
CREATE TABLE IF NOT EXISTS message_files(project TEXT,id TEXT,content TEXT NOT NULL,PRIMARY KEY(project,id));
CREATE TABLE IF NOT EXISTS delivery_meta (
  project TEXT, id TEXT, target TEXT, binding TEXT,
  attempts INTEGER DEFAULT 0, lastAttemptAt INTEGER DEFAULT 0,
  nextAttemptAt INTEGER DEFAULT 0, updatedAt INTEGER,
  PRIMARY KEY(project,id,target)
);
CREATE TABLE IF NOT EXISTS audiences (
  project TEXT, id TEXT, addresses TEXT, PRIMARY KEY(project,id)
);
CREATE TABLE IF NOT EXISTS receipt_queue (
  project TEXT, id TEXT, source TEXT, target TEXT, space TEXT, wantsConfirm INTEGER,
  isRead INTEGER, attempts INTEGER DEFAULT 0, nextAt INTEGER DEFAULT 0,
  PRIMARY KEY(project,id,source)
);
CREATE INDEX IF NOT EXISTS ack_due ON receipt_queue(project,nextAt);
-- Receipt of a particular tool result is distinct from marking a
-- discussion read. No incoming text or host session IDs belong here.
CREATE TABLE IF NOT EXISTS native_fetches (
  project TEXT, target TEXT, id TEXT, PRIMARY KEY(project,target,id)
) WITHOUT ROWID;
-- Local tool returns only. Do not change the read receipt or suppress
-- later native reminders when an independent bridge lists its inbox.
CREATE TABLE IF NOT EXISTS session_fetches (
  project TEXT, id TEXT, target TEXT, fetchedAt INTEGER NOT NULL,
  PRIMARY KEY(project,id,target)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS owner_notes (
  project TEXT, id TEXT, note TEXT NOT NULL, PRIMARY KEY(project,id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS answer_drafts (
  project TEXT, id TEXT, data TEXT NOT NULL, PRIMARY KEY(project,id)
) WITHOUT ROWID;
COMMIT;
