import { ApplicationCommandType } from "discord.js"
import type { ChatInputCommandInteraction, GuildMember, PartialGuildMember } from "discord.js"
import type { Command } from "../core/commandRegistry"
import type { RoleTimer } from "../database/repositories/joinRoles"
import { english, type TranslationKey } from "../localization"
import { TimedRoles } from "./joinRoles"

export default class SwitchingRoles extends TimedRoles {
    protected readonly taskName = "switchingRoles.checkRoles"
    protected readonly timers = this.bot.db.switchingRoles
    private readonly roles = new Map(Object.entries(this.config.switchingRoles.roles))

    protected get sources() { return this.roles.keys() }

    ownsRole(userId: string, roleId: string): boolean {
        return this.timers.get(userId, roleId) !== null
    }

    private text(key: Extract<TranslationKey, `switching.${string}`>) {
        const value = (this.bot.t ?? english)(key)
        const limit = key === "switching.description" ? 100 : 2000
        return value.trim() && value.length <= limit ? value : english(key)
    }

    readonly commands: Command[] = this.config.switchingRoles.temp.first ? [{
        data: {
            type: ApplicationCommandType.ChatInput,
            name: "updaterole",
            description: this.text("switching.description")
        },
        execute: async (interaction: ChatInputCommandInteraction): Promise<string> => {
            if (interaction.guildId !== this.config.bot.guildId) return this.text("switching.unavailable")
            const { first, second } = this.config.switchingRoles.temp
            if (!first || !second || first === second || !this.roles.get(first)?.includes(second)) {
                return this.text("switching.notConfigured")
            }
            return this.bot.withMember(interaction.user.id, async () => {
                const timer = this.timers.get(interaction.user.id, first)
                if (!timer) return this.text("switching.noTimer")
                const now = Date.now()
                if (timer.dueAt > now) return this.text("switching.notReady")
                return await this.processTimer(timer, now) ? this.text("switching.updated") : this.text("switching.notUpdated")
            })
        }
    }] : []

    protected rolesAdded(before: GuildMember | PartialGuildMember, after: GuildMember): void {
        const now = Date.now()
        const due = now + Math.round(this.config.switchingRoles.duration * 86_400_000)
        for (const id of this.roles.keys()) {
            if (!before.roles.cache.has(id) && after.roles.cache.has(id) && !this.bot.restrictsRole(after.id, id)) {
                this.timers.schedule(after.id, id, now, due)
            }
        }
    }

    protected async applyTimer(member: GuildMember, timer: RoleTimer): Promise<boolean> {
        const targets = new Set(this.roles.get(timer.roleId))
        targets.delete(timer.roleId)
        if (!targets.size) throw new Error(`No replacements configured for ${timer.roleId}`)
        // Keep the original timer, not a partial switch or a new claim on a target.
        for (const id of targets) if (this.bot.restrictsRole(member.id, id)) return false

        // Keep the source until every grant succeeds. Single-ID PUTs are safe to retry.
        for (const id of targets) {
            if (!member.roles.cache.has(id)) await member.roles.add(id)
            if (!this.timers.isCurrent(timer) || !member.roles.cache.has(timer.roleId)) return false
        }
        await member.roles.remove(timer.roleId)
        return true
    }
}
