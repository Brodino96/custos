import type { Database } from "bun:sqlite"

export interface Application {
    id: number
    userId: string
    answers: Record<string, string>
    revision: number
    status: "pending" | "approved" | "denied"
    submittedAt: number
    updatedAt: number
    reviewerId: string | null
    reason: string | null
    decidedAt: number | null
}

export interface Membership {
    userId: string
    tier: "probation" | "full"
    dueAt: number | null
    pausedAt: number | null
    pending: boolean
}

type ApplicationRow = Omit<Application, "answers"> & { answers: string }
type MemberRow = Omit<Membership, "tier" | "pending"> & { pending: number }
type MessageKey = "application" | "review"
type Message = { channelId: string, messageId: string }

const applications = `
    SELECT a.id, a.user_id AS userId, r.answers, a.revision, a.status,
           a.submitted_at AS submittedAt, a.updated_at AS updatedAt,
           a.reviewer_id AS reviewerId, a.reason, a.decided_at AS decidedAt
    FROM whitelist_applications a JOIN whitelist_revisions r
      ON r.application_id = a.id AND r.revision = a.revision
`
const memberships = `
    SELECT user_id AS userId, due_at AS dueAt, paused_at AS pausedAt, pending FROM whitelist_memberships
`

function application(row: ApplicationRow | null): Application | null {
    return row && { ...row, answers: JSON.parse(row.answers) }
}

function member(row: MemberRow): Membership {
    return { ...row, tier: row.dueAt === null ? "full" : "probation", pending: Boolean(row.pending) }
}

export class WhitelistRepository {
    constructor(private readonly db: Database) {}

    latest(userId: string): Application | null {
        return application(this.db.query<ApplicationRow, [string]>(`
            ${applications} WHERE a.user_id = ? ORDER BY a.id DESC LIMIT 1
        `).get(userId))
    }

    oldest(): Application | null {
        // IDs track insertion order even when timestamps tie or the clock moves backwards.
        return application(this.db.query<ApplicationRow, []>(`
            ${applications} WHERE a.status = 'pending' ORDER BY a.id LIMIT 1
        `).get())
    }

    count(): number {
        return this.db.query<{ n: number }, []>(`
            SELECT count(*) AS n FROM whitelist_applications WHERE status = 'pending'
        `).get()!.n
    }

    submit(userId: string, answers: Record<string, string>, expectedId: number, expectedRevision: number,
        cooldownMs: number, now = Date.now()): Application | null {
        return this.db.transaction(() => {
            const previous = this.latest(userId)
            if ((previous?.id ?? 0) !== expectedId || (previous?.revision ?? 0) !== expectedRevision) return null
            if (this.membership(userId) || previous?.status === "approved") return null
            if (previous?.status === "denied" && now < previous.decidedAt! + cooldownMs) return null

            let id: number
            let revision: number
            if (previous?.status === "pending") {
                id = previous.id
                revision = previous.revision + 1
                this.db.query(`UPDATE whitelist_applications SET revision = ?, updated_at = ? WHERE id = ?`)
                    .run(revision, now, id)
            } else {
                id = this.db.query<{ id: number }, [string, number, number]>(`
                    INSERT INTO whitelist_applications (user_id, submitted_at, updated_at) VALUES (?, ?, ?) RETURNING id
                `).get(userId, now, now)!.id
                revision = 1
            }
            this.db.query(`
                INSERT INTO whitelist_revisions (application_id, revision, answers, created_at) VALUES (?, ?, ?, ?)
            `).run(id, revision, JSON.stringify(answers), now)
            return this.latest(userId)
        }).immediate()
    }

    decide(id: number, revision: number, actorId: string, approved: boolean, reason: string | null,
        durationMs: number, now = Date.now()): Application | null {
        if (!approved && !reason?.trim()) return null
        return this.db.transaction(() => {
            const head = this.oldest()
            if (!head || head.id !== id || head.revision !== revision || head.userId === actorId) return null
            if (this.membership(head.userId)) return null

            this.db.query(`
                UPDATE whitelist_applications SET status = ?, reviewer_id = ?, reason = ?, decided_at = ?, updated_at = ?
                WHERE id = ?
            `).run(approved ? "approved" : "denied", actorId, approved ? null : reason, now, now, id)
            if (approved) {
                this.db.query("INSERT INTO whitelist_memberships (user_id, due_at) VALUES (?, ?)")
                    .run(head.userId, now + durationMs)
            }
            return this.latest(head.userId)
        }).immediate()
    }

    membership(userId: string): Membership | null {
        const row = this.db.query<MemberRow, [string]>(`${memberships} WHERE user_id = ?`).get(userId)
        return row && member(row)
    }

    members(): Membership[] {
        return this.db.query<MemberRow, []>(`${memberships} ORDER BY user_id`).all().map(member)
    }

    legacyCandidates(roleId: string): string[] {
        return this.db.query<{ user_id: string }, [string]>(`
            SELECT user_id FROM whitelist_legacy_deadlines WHERE role_id = ? ORDER BY user_id
        `).all(roleId).map(row => row.user_id)
    }

    legacyDueAt(userId: string, roleId: string): number | null {
        return this.db.query<{ dueAt: number }, [string, string]>(`
            SELECT switch_at AS dueAt FROM whitelist_legacy_deadlines WHERE user_id = ? AND role_id = ?
        `).get(userId, roleId)?.dueAt ?? null
    }

    consumeLegacyDeadline(userId: string, roleId: string): void {
        this.db.query("DELETE FROM whitelist_legacy_deadlines WHERE user_id = ? AND role_id = ?").run(userId, roleId)
    }

    dueUsers(now = Date.now()): string[] {
        return this.db.query<{ user_id: string }, [number]>(`
            SELECT user_id FROM whitelist_memberships WHERE paused_at IS NULL AND due_at <= ?
            UNION SELECT user_id FROM whitelist_memberships WHERE pending = 1 ORDER BY user_id
        `).all(now).map(row => row.user_id)
    }

    pause(userId: string, now = Date.now()): void {
        this.db.query(`
            UPDATE whitelist_memberships SET paused_at = ? WHERE user_id = ? AND due_at IS NOT NULL AND paused_at IS NULL
        `).run(now, userId)
    }

    resume(userId: string, now = Date.now()): void {
        this.db.query(`
            UPDATE whitelist_memberships SET due_at = due_at + max(0, ? - paused_at), paused_at = NULL
            WHERE user_id = ? AND paused_at IS NOT NULL
        `).run(now, userId)
    }

    promote(userId: string, now = Date.now()): boolean {
        return this.db.query(`
            UPDATE whitelist_memberships SET due_at = NULL, pending = 1
            WHERE user_id = ? AND paused_at IS NULL AND due_at <= ?
        `).run(userId, now).changes === 1
    }

    markPending(userId: string): void {
        this.db.query("UPDATE whitelist_memberships SET pending = 1 WHERE user_id = ?").run(userId)
    }

    synced(userId: string): void {
        this.db.query("UPDATE whitelist_memberships SET pending = 0 WHERE user_id = ?").run(userId)
    }

    enroll(userId: string, dueAt: number | null): boolean {
        return this.db.query(`
            INSERT INTO whitelist_memberships (user_id, due_at)
            SELECT ?, ? WHERE NOT EXISTS (
                SELECT 1 FROM whitelist_applications WHERE user_id = ? AND status = 'pending'
            ) ON CONFLICT(user_id) DO NOTHING
        `).run(userId, dueAt, userId).changes === 1
    }

    message(key: MessageKey): Message | null {
        return this.db.query<Message, [MessageKey]>(`
            SELECT channel_id AS channelId, message_id AS messageId FROM whitelist_messages WHERE key = ?
        `).get(key)
    }

    saveMessage(key: MessageKey, channelId: string, messageId: string): void {
        this.db.query(`
            INSERT INTO whitelist_messages (key, channel_id, message_id) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET channel_id = excluded.channel_id, message_id = excluded.message_id
        `).run(key, channelId, messageId)
    }
}
