export default `
CREATE TABLE metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
) STRICT;

CREATE TABLE warnings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    moderator_id TEXT NOT NULL,
    reason TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER CHECK (expires_at >= created_at)
) STRICT;
CREATE INDEX warnings_member ON warnings(user_id, created_at, id);
CREATE INDEX warnings_due ON warnings(expires_at, user_id) WHERE expires_at IS NOT NULL;

CREATE TABLE exiles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    moderator_id TEXT NOT NULL,
    reason TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER CHECK (expires_at >= created_at),
    ended_at INTEGER,
    ended_by TEXT,
    previous_roles TEXT NOT NULL DEFAULT '[]' CHECK (json_type(previous_roles) = 'array')
) STRICT;
CREATE UNIQUE INDEX active_exile ON exiles(user_id) WHERE ended_at IS NULL;

CREATE TABLE join_roles (
    user_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    assigned_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at >= assigned_at),
    PRIMARY KEY (user_id, role_id)
) STRICT;
CREATE INDEX join_roles_due ON join_roles(expires_at);

CREATE TABLE switching_roles (
    user_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    assigned_at INTEGER NOT NULL,
    switch_at INTEGER NOT NULL CHECK (switch_at >= assigned_at),
    PRIMARY KEY (user_id, role_id)
) STRICT;
CREATE INDEX switching_roles_due ON switching_roles(switch_at);

CREATE TABLE persistent_roles (
    user_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    PRIMARY KEY (user_id, role_id)
) STRICT;
`
