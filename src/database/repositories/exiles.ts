import type { Statements } from "../statements"

export interface ExileRecord {
    id: number
    user_id: string
    moderator_id: string
    reason: string | null
    created_at: number
    expires_at: number | null
    ended_at: number | null
    ended_by: string | null
    previous_roles: string
}

export class ExilesRepository {
    private readonly insert
    private readonly active
    private readonly finish

    constructor(db: Statements) {
        this.insert = db.query<ExileRecord, [string, string, string, number, string | null, number | null]>(`
            INSERT INTO exiles (user_id, moderator_id, previous_roles, created_at, reason, expires_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id) WHERE ended_at IS NULL DO NOTHING
            RETURNING *
        `)
        this.active = db.query<ExileRecord, [string]>(`
            SELECT * FROM exiles WHERE user_id = ? AND ended_at IS NULL
        `)
        this.finish = db.query<ExileRecord, [number, string, number]>(`
            UPDATE exiles SET ended_at = ?, ended_by = ? WHERE id = ? AND ended_at IS NULL
            RETURNING *
        `)
    }

    /** Returns null if the user already has an active exile. */
    add(userId: string, moderatorId: string, previousRoles: readonly string[], createdAt = Date.now(),
        reason: string | null = null, expiresAt: number | null = null): ExileRecord | null {
        return this.insert.get(userId, moderatorId, JSON.stringify(previousRoles), createdAt, reason, expiresAt)
    }

    getActive(userId: string): ExileRecord | null {
        return this.active.get(userId)
    }

    end(id: number, moderatorId: string, endedAt = Date.now()): ExileRecord | null {
        return this.finish.get(endedAt, moderatorId, id)
    }
}
