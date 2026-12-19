import type { Statements } from "../statements"
import { RoleTimersRepository } from "./joinRoles"

export class SwitchingRolesRepository extends RoleTimersRepository {
    constructor(db: Statements) {
        super(db, "switching_roles")
    }
}
