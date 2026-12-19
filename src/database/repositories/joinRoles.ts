import type { Database } from "bun:sqlite"

export interface RoleTimer {
    userId: string
    roleId: string
    assignedAt: number
    dueAt: number
}

export class JoinRolesRepository {
    private readonly insert
    private readonly selectDue
    private readonly selectOne
    private readonly deleteOne
    private readonly deleteCurrent
    private readonly deleteUser

    constructor(db: Database) {
        const select = `SELECT user_id AS userId, role_id AS roleId, assigned_at AS assignedAt,
            expires_at AS dueAt FROM join_roles`
        this.insert = db.query<void, [string, string, number, number]>(`
            INSERT INTO join_roles (user_id, role_id, assigned_at, expires_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(user_id, role_id) DO NOTHING`)
        this.selectDue = db.query<RoleTimer, [number]>(`${select}
            WHERE expires_at <= ? ORDER BY expires_at, user_id, role_id`)
        this.selectOne = db.query<RoleTimer, [string, string]>(`${select} WHERE user_id = ? AND role_id = ?`)
        this.deleteOne = db.query<void, [string, string]>(`DELETE FROM join_roles WHERE user_id = ? AND role_id = ?`)
        this.deleteCurrent = db.query<void, [string, string, number, number]>(`
            DELETE FROM join_roles WHERE user_id = ? AND role_id = ? AND assigned_at = ? AND expires_at = ?`)
        this.deleteUser = db.query<void, [string]>(`DELETE FROM join_roles WHERE user_id = ?`)
    }

    schedule(userId: string, roleId: string, assignedAt: number, dueAt: number): boolean {
        return this.insert.run(userId, roleId, assignedAt, dueAt).changes === 1
    }

    due(now: number): RoleTimer[] {
        return this.selectDue.all(now)
    }

    get(userId: string, roleId: string): RoleTimer | null {
        return this.selectOne.get(userId, roleId)
    }

    isCurrent(timer: RoleTimer): boolean {
        const current = this.get(timer.userId, timer.roleId)
        return current?.assignedAt === timer.assignedAt && current.dueAt === timer.dueAt
    }

    cancel(userId: string, roleId: string): void {
        this.deleteOne.run(userId, roleId)
    }

    cancelUser(userId: string): void {
        this.deleteUser.run(userId)
    }

    complete(timer: RoleTimer): void {
        // A loss and re-grant while Discord was responding may have started a new timer.
        this.deleteCurrent.run(timer.userId, timer.roleId, timer.assignedAt, timer.dueAt)
    }
}
