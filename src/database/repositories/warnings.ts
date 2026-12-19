import type { Statements } from "../statements"

export interface Warning {
    id: number
    user_id: string
    moderator_id: string
    reason: string | null
    created_at: number
    expires_at: number | null
}

export class WarningsRepository {
    private readonly insert
    private readonly byUser
    private readonly due
    private readonly deleteOne
    private readonly deleteAll

    constructor(db: Statements) {
        this.insert = db.query<Warning, [string, string, string | null, number, number | null, number]>(`
            INSERT INTO warnings (user_id, moderator_id, reason, created_at, expires_at)
            SELECT ?1, ?2, ?3, ?4, ?5
            WHERE (SELECT COUNT(*) FROM warnings WHERE user_id = ?1) < ?6
            RETURNING *
        `)
        this.byUser = db.query<Warning, [string]>(`
            SELECT * FROM warnings WHERE user_id = ? ORDER BY created_at, id
        `)
        this.due = db.query<{ user_id: string }, [number]>(`
            SELECT DISTINCT user_id FROM warnings WHERE expires_at <= ?
        `)
        this.deleteOne = db.query<never, [number]>("DELETE FROM warnings WHERE id = ?")
        this.deleteAll = db.query<never, [string]>("DELETE FROM warnings WHERE user_id = ?")
    }

    /** Returns null at capacity. Pending expirations still count until acknowledged. */
    add(userId: string, moderatorId: string, limit: number, createdAt = Date.now(),
        expiresAt: number | null = null, reason: string | null = null): Warning | null {
        return this.insert.get(userId, moderatorId, reason, createdAt, expiresAt, limit)
    }

    list(userId: string): Warning[] {
        return this.byUser.all(userId)
    }

    dueUsers(now = Date.now()): string[] {
        return this.due.all(now).map(row => row.user_id)
    }

    remove(id: number): boolean {
        return this.deleteOne.run(id).changes === 1
    }

    clear(userId: string): number {
        return this.deleteAll.run(userId).changes
    }
}
