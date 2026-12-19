import type { GuildMember } from "discord.js"
import type { Bot } from "../core/bot"
import Logger from "../utils/logger"
import { ModerationService } from "./moderation/service"

export default class Exile extends ModerationService {
    private readonly marker = this.config.moderation.exile.roleId
    private readonly restricted = new Set(this.config.moderation.exile.restrictedRoles)
    private readonly exiles = this.bot.db.exiles

    constructor(bot: Bot) { super(bot, "exile", bot.db.exiles) }

    authorized(actor: GuildMember) { return this.bot.permissions.isModerator(actor) }
    override roles(id: number) { return this.exiles.roles(id) }
    protected override snapshot(member: GuildMember) {
        return [...this.restricted].filter(id => member.roles.cache.has(id))
    }

    restrictsRole(userId: string, id: string) {
        // Keep the timer and other grant paths paused until any outstanding
        // restoration is resolved, even after the case itself has expired.
        return this.restricted.has(id) && (this.cases.hasActive(userId) || this.exiles.pendingRoles(userId).includes(id))
    }

    ownsRole(userId: string, id: string) {
        return id === this.marker || this.restrictsRole(userId, id)
    }

    protected needsSync(member: GuildMember) {
        const active = this.cases.hasActive(member.id)
        if (this.marker && member.roles.cache.has(this.marker) !== active) return true
        return active && this.snapshot(member).length > 0
    }

    protected async apply(member: GuildMember) {
        const active = this.cases.hasActive(member.id)
        // We have confirmed presence under the member lock. An absent member
        // stays paused until the whitelist processes their next join.
        if (!active && this.config.whitelist.enabled) this.bot.db.whitelist.resume(member.id)
        // Enforcement never adds new roles to the original restoration snapshot.
        const roles = active ? this.snapshot(member) : this.exiles.pendingRoles(member.id)
        const failures: unknown[] = []
        // A marker failure must not prevent restriction enforcement or restoration.
        if (this.marker) {
            try {
                await this.change(member, this.marker, active)
            } catch (error) {
                Logger.debug(`Exile marker ${this.marker} failed for user ${member.id}`, "Moderation", error)
                failures.push(error)
            }
        }
        for (const id of roles) {
            try {
                if (active) {
                    await this.change(member, id, false)
                    continue
                }
                const timer = this.bot.db.joinRoles.get(member.id, id)
                if (this.restricted.has(id) && (!timer || timer.dueAt > Date.now())) {
                    await this.change(member, id, true)
                }
                this.exiles.restored(member.id, id)
            } catch (error) {
                Logger.debug(`Exile role ${id} failed for user ${member.id}`, "Moderation", error)
                failures.push(error)
            }
        }
        if (failures.length) throw new AggregateError(failures, "Exile role sync failed")
    }
}
