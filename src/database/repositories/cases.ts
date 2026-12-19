import type { Database } from "bun:sqlite"

export interface CaseRow {
    id: number
    user_id: string
    moderator_id: string
    created_at: number
    expires_at: number | null
    reason: string | null
    ended_at: number | null
    ended_by: string | null
    end_reason: "removed" | "expired" | null
}

export const caseColumns = "id, user_id, moderator_id, created_at, expires_at, reason, ended_at, ended_by, end_reason"

export abstract class CasesRepository {
    private readonly insert
    private readonly history
    private readonly remove
    private readonly due
    private readonly expireDue
    private readonly expireMember
    private readonly openUsers
    private readonly openCase

    protected constructor(protected readonly db: Database, private readonly kind: "warnings" | "exiles") {
        const conflict = kind === "exiles" ? "ON CONFLICT(user_id) WHERE ended_at IS NULL DO NOTHING" : ""
        this.insert = db.query<CaseRow, [string, string, string, number, number | null]>(`
            INSERT INTO ${kind} (user_id, moderator_id, reason, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?) ${conflict} RETURNING ${caseColumns}
        `)
        this.history = db.query<CaseRow, [string]>(`
            SELECT ${caseColumns} FROM ${kind} WHERE user_id = ?
            ORDER BY ended_at IS NULL DESC, created_at DESC, id DESC
        `)
        this.remove = db.query<CaseRow, [number, string, string, number]>(`
            UPDATE ${kind} SET ended_at = ?1, ended_by = ?2, end_reason = 'removed'
            WHERE user_id = ?3 AND id = ?4 AND ended_at IS NULL
              AND (expires_at IS NULL OR expires_at > ?1)
            RETURNING ${caseColumns}
        `)
        const due = "ended_at IS NULL AND expires_at <= ?"
        // DISTINCT otherwise favors scanning all open users over seeking the due range.
        this.due = db.query<{ user_id: string }, [number]>(`
            SELECT DISTINCT user_id FROM ${kind} INDEXED BY ${kind}_due WHERE ${due} ORDER BY user_id
        `)
        const expire = `UPDATE ${kind} SET ended_at = expires_at, ended_by = NULL, end_reason = 'expired' WHERE ${due}`
        this.expireDue = db.query<never, [number]>(expire)
        this.expireMember = db.query<never, [number, string]>(`${expire} AND user_id = ?`)
        this.openUsers = db.query<{ user_id: string }, []>(`
            SELECT DISTINCT user_id FROM ${kind} WHERE ended_at IS NULL ORDER BY user_id
        `)
        this.openCase = db.query<{ id: number }, [string]>(`
            SELECT id FROM ${kind} WHERE user_id = ? AND ended_at IS NULL LIMIT 1
        `)
    }

    list(userId: string): CaseRow[] {
        return this.history.all(userId)
    }

    add(userId: string, actorId: string, reason: string, expiresAt: number | null,
        roles: readonly string[] = [], now = Date.now()): CaseRow | null {
        return this.insert.get(userId, actorId, reason, now, expiresAt)
    }

    end(userId: string, id: number, actorId: string, now = Date.now()): CaseRow | null {
        return this.remove.get(now, actorId, userId, id)
    }

    dueUsers(now = Date.now()): string[] {
        return this.due.all(now).map(row => row.user_id)
    }

    expireUser(userId: string, now = Date.now()): void {
        this.expireMember.run(now, userId)
    }

    expire(now = Date.now()): void {
        this.expireDue.run(now)
    }

    activeUsers(): string[] {
        return this.openUsers.all().map(row => row.user_id)
    }

    hasActive(userId: string): boolean {
        return this.openCase.get(userId) !== null
    }

    pendingUsers(): string[] {
        return this.db.query<{ user_id: string }, [string]>(
            "SELECT user_id FROM case_sync WHERE kind = ? ORDER BY user_id"
        ).all(this.kind).map(row => row.user_id)
    }

    isPending(userId: string): boolean {
        return this.db.query<{ user_id: string }, [string, string]>(
            "SELECT user_id FROM case_sync WHERE kind = ? AND user_id = ?"
        ).get(this.kind, userId) !== null
    }

    markPending(userId: string): void {
        this.db.query("INSERT INTO case_sync(kind, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(this.kind, userId)
    }

    synced(userId: string): void {
        this.db.query("DELETE FROM case_sync WHERE kind = ? AND user_id = ?").run(this.kind, userId)
    }
}
