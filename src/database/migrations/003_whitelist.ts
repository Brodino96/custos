export default `
CREATE TABLE whitelist_applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
    submitted_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    reviewer_id TEXT CHECK (reviewer_id <> user_id),
    reason TEXT,
    decided_at INTEGER,
    CHECK ((status = 'pending') = (reviewer_id IS NULL)),
    CHECK ((status = 'pending') = (decided_at IS NULL)),
    CHECK ((status = 'denied') = (reason IS NOT NULL))
) STRICT;
CREATE INDEX whitelist_latest ON whitelist_applications(user_id, id);
CREATE UNIQUE INDEX whitelist_one_pending ON whitelist_applications(user_id) WHERE status = 'pending';
CREATE INDEX whitelist_queue ON whitelist_applications(id) WHERE status = 'pending';

CREATE TABLE whitelist_revisions (
    application_id INTEGER NOT NULL REFERENCES whitelist_applications(id),
    revision INTEGER NOT NULL,
    answers TEXT NOT NULL CHECK (json_type(answers) = 'object'),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (application_id, revision)
) STRICT;

CREATE TABLE whitelist_memberships (
    user_id TEXT PRIMARY KEY,
    due_at INTEGER,
    paused_at INTEGER CHECK (due_at IS NOT NULL OR paused_at IS NULL),
    pending INTEGER NOT NULL DEFAULT 1 CHECK (pending IN (0, 1))
) STRICT;
CREATE INDEX whitelist_due ON whitelist_memberships(due_at) WHERE paused_at IS NULL AND due_at IS NOT NULL;
CREATE INDEX whitelist_pending ON whitelist_memberships(user_id) WHERE pending = 1;

-- Exiles need not change any Discord roles. Start the pause in the same
-- transaction as the case, preserving any earlier pause due to absence.
CREATE TRIGGER whitelist_exile_pause AFTER INSERT ON exiles WHEN NEW.ended_at IS NULL
BEGIN
    UPDATE whitelist_memberships SET paused_at = COALESCE(paused_at, NEW.created_at), pending = 1
    WHERE user_id = NEW.user_id AND due_at IS NOT NULL;
END;

CREATE TABLE whitelist_messages (
    key TEXT PRIMARY KEY CHECK (key IN ('application', 'review')),
    channel_id TEXT NOT NULL,
    message_id TEXT NOT NULL
) STRICT;
`
