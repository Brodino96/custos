import type { Database } from "bun:sqlite"
import { CasesRepository } from "./cases"

export class WarningsRepository extends CasesRepository {
    constructor(db: Database) {
        super(db, "warnings")
    }
}
