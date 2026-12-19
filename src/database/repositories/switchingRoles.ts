import type { Database } from "bun:sqlite"
import { RoleTimersRepository } from "./joinRoles"

export class SwitchingRolesRepository extends RoleTimersRepository {
    constructor(db: Database) {
        super(db, "switching_roles")
    }
}
