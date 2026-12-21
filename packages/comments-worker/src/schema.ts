export const schemaVersion = 3;
export const migrations = [
  [
    'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, provider_uid TEXT NOT NULL,
      display_name TEXT NOT NULL, custom_name INTEGER NOT NULL DEFAULT 0, email TEXT,
      avatar_blob BLOB, avatar_mime TEXT, avatar_etag TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(provider, provider_uid))`,
    `CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, page_key TEXT NOT NULL, parent_id TEXT,
      reply_to_id TEXT, reply_to_name TEXT, user_id TEXT NOT NULL REFERENCES users(id),
      author_name TEXT NOT NULL, is_owner INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'approved', notified INTEGER NOT NULL DEFAULT 0,
      client_nonce TEXT, ip_hash TEXT, created_at INTEGER NOT NULL)`,
    'CREATE INDEX IF NOT EXISTS idx_comments_thread_status ON comments(thread_id, status, created_at)',
    'CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments(parent_id, status, created_at)',
    'CREATE INDEX IF NOT EXISTS idx_comments_status_time ON comments(status, created_at DESC)',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_comments_user_nonce ON comments(user_id, client_nonce) WHERE client_nonce IS NOT NULL',
    'CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)',
    'CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)',
    'CREATE TABLE IF NOT EXISTS oauth_states (state TEXT PRIMARY KEY, provider TEXT NOT NULL, return_to TEXT NOT NULL, nonce_hash TEXT NOT NULL, code_verifier TEXT, expires_at INTEGER NOT NULL)',
    'CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states(expires_at)',
    'CREATE TABLE IF NOT EXISTS rate_limits (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL)',
    'CREATE INDEX IF NOT EXISTS idx_rate_limits_expires ON rate_limits(expires_at)',
  ],
  ['ALTER TABLE comments ADD COLUMN notify_attempt INTEGER NOT NULL DEFAULT 0'],
  [
    'ALTER TABLE comments ADD COLUMN notify_payload TEXT',
    'ALTER TABLE comments ADD COLUMN notify_started INTEGER',
    'UPDATE comments SET notify_started=0 WHERE notified=0 AND notify_attempt<>0',
  ],
];

export const visibleComment = "c.status='approved' AND (c.parent_id IS NULL OR EXISTS (SELECT 1 FROM comments root WHERE root.id=c.parent_id AND root.status='approved'))";
export const deleteThread = "UPDATE comments SET status='deleted' WHERE id=? OR parent_id=?";
