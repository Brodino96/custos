import type { Statements } from "../statements"

export interface RoleTimer {
    userId: string
    roleId: string
    assignedAt: number
    dueAt: number
}

// Only the two fixed schema identifiers vary; all event data is bound.
export abstract class RoleTimersRepository {
    private readonly insert
    private readonly selectDue
    private readonly selectOne
    private readonly deleteOne
    private readonly deleteCurrent
    private readonly deleteUser

    protected constructor(db: Statements, table: "join_roles" | "switching_roles") {
        const deadline = table === "join_roles" ? "expires_at" : "switch_at"
        const select = `SELECT user_id AS userId, role_id AS roleId, assigned_at AS assignedAt,
            ${deadline} AS dueAt FROM ${table}`
        this.insert = db.query<void, [string, string, number, number]>(`
            INSERT INTO ${table} (user_id, role_id, assigned_at, ${deadline}) VALUES (?, ?, ?, ?)
            ON CONFLICT(user_id, role_id) DO NOTHING`)
        this.selectDue = db.query<RoleTimer, [number]>(`${select}
            WHERE ${deadline} <= ? ORDER BY ${deadline}, user_id, role_id`)
        this.selectOne = db.query<RoleTimer, [string, string]>(`${select} WHERE user_id = ? AND role_id = ?`)
        this.deleteOne = db.query<void, [string, string]>(`DELETE FROM ${table} WHERE user_id = ? AND role_id = ?`)
        this.deleteCurrent = db.query<void, [string, string, number, number]>(`
            DELETE FROM ${table} WHERE user_id = ? AND role_id = ? AND assigned_at = ? AND ${deadline} = ?`)
        this.deleteUser = db.query<void, [string]>(`DELETE FROM ${table} WHERE user_id = ?`)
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

export class JoinRolesRepository extends RoleTimersRepository {
    constructor(db: Statements) {
        super(db, "join_roles")
    }
}
