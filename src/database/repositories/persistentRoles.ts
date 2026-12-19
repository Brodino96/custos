import type { Statements } from "../statements"
import { writeTransaction } from "../transaction"

export class PersistentRolesRepository {
    private readonly select
    private readonly deleteUser
    readonly replace: (userId: string, roleIds: readonly string[]) => void

    constructor(db: Statements) {
        this.select = db.query<{ roleId: string }, [string]>(`
            SELECT role_id AS roleId FROM persistent_roles WHERE user_id = ? ORDER BY role_id`)
        this.deleteUser = db.query<void, [string]>("DELETE FROM persistent_roles WHERE user_id = ?")
        const insert = db.query<void, [string, string]>("INSERT INTO persistent_roles (user_id, role_id) VALUES (?, ?)")
        this.replace = (userId, roleIds) => writeTransaction(db.connection, () => {
            this.clear(userId)
            for (const roleId of new Set(roleIds)) insert.run(userId, roleId)
        })
    }

    list(userId: string): string[] {
        return this.select.all(userId).map(row => row.roleId)
    }

    clear(userId: string): void {
        this.deleteUser.run(userId)
    }
}
