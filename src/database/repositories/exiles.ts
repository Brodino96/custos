import type { Database } from "bun:sqlite"
import { caseColumns, CasesRepository, type CaseRow } from "./cases"

export class ExilesRepository extends CasesRepository {
    constructor(db: Database) {
        super(db, "exiles")
    }

    override add(userId: string, actorId: string, reason: string, expiresAt: number | null,
        roles: readonly string[] = [], now = Date.now()): CaseRow | null {
        return this.db.transaction(() => {
            const row = super.add(userId, actorId, reason, expiresAt, roles, now)
            if (!row) return null
            const save = this.db.query<never, [number, string]>("INSERT INTO exile_roles(case_id, role_id) VALUES (?, ?)")
            for (const role of new Set(roles)) save.run(row.id, role)
            return row
        }).immediate()
    }

    getActive(userId: string): CaseRow | null {
        return this.db.query<CaseRow, [string]>(`
            SELECT ${caseColumns} FROM exiles WHERE user_id = ? AND ended_at IS NULL
        `).get(userId)
    }

    roles(caseId: number): string[] {
        return this.db.query<{ role_id: string }, [number]>(`
            SELECT role_id FROM exile_roles WHERE case_id = ? ORDER BY rowid
        `).all(caseId).map(row => row.role_id)
    }

    pendingRoles(userId: string): string[] {
        return this.db.query<{ role_id: string }, [string]>(`
            SELECT DISTINCT role_id FROM exiles JOIN exile_roles ON case_id = exiles.id
            WHERE user_id = ? AND ended_at IS NOT NULL AND restored = 0 ORDER BY role_id
        `).all(userId).map(row => row.role_id)
    }

    restored(userId: string, roleId: string): void {
        this.db.query(`
            UPDATE exile_roles SET restored = 1 WHERE role_id = ? AND case_id IN (
                SELECT id FROM exiles WHERE user_id = ? AND ended_at IS NOT NULL
            )
        `).run(roleId, userId)
    }
}
