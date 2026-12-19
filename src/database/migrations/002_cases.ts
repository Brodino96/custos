// Queue each transition in the same SQLite statement, including bulk expiry.
function caseSchema(table: "warnings" | "exiles") {
    return `
    ALTER TABLE ${table} ADD COLUMN end_reason TEXT CHECK (end_reason IN ('removed', 'expired'));
    CREATE INDEX ${table}_due ON ${table}(expires_at, user_id)
        WHERE ended_at IS NULL AND expires_at IS NOT NULL;

    CREATE TRIGGER ${table}_added AFTER INSERT ON ${table} BEGIN
        INSERT INTO case_sync(kind, user_id) VALUES ('${table}', NEW.user_id) ON CONFLICT DO NOTHING;
    END;
    CREATE TRIGGER ${table}_ended AFTER UPDATE OF ended_at ON ${table}
    WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL BEGIN
        INSERT INTO case_sync(kind, user_id) VALUES ('${table}', NEW.user_id) ON CONFLICT DO NOTHING;
    END;
    `
}

export default `
CREATE TABLE case_sync (
    kind TEXT NOT NULL CHECK (kind IN ('warnings', 'exiles')),
    user_id TEXT NOT NULL,
    PRIMARY KEY (kind, user_id)
) STRICT;

ALTER TABLE warnings ADD COLUMN ended_at INTEGER;
ALTER TABLE warnings ADD COLUMN ended_by TEXT;

DROP INDEX warnings_due;
${caseSchema("warnings")}
${caseSchema("exiles")}
UPDATE exiles SET end_reason = 'removed' WHERE ended_at IS NOT NULL;
-- Per-user expiry can use active_exile for exiles; warnings allow multiple open rows.
CREATE INDEX warnings_member_due ON warnings(user_id, expires_at)
    WHERE ended_at IS NULL AND expires_at IS NOT NULL;
CREATE INDEX exiles_member ON exiles(user_id, created_at, id);

-- Only explicit v2 snapshots confer restoration rights. Never import previous_roles.
CREATE TABLE exile_roles (
    case_id INTEGER NOT NULL REFERENCES exiles(id),
    role_id TEXT NOT NULL,
    restored INTEGER NOT NULL DEFAULT 0 CHECK (restored IN (0, 1)),
    PRIMARY KEY (case_id, role_id)
) STRICT;
`
