import type { GuildMember, Interaction, PartialGuildMember } from "discord.js"
import type { RoleTimer, RoleTimersRepository } from "../database/repositories/joinRoles"
import Logger from "../utils/logger"
import { BotModule } from "./bot"

export abstract class TimedRoles extends BotModule {
    protected abstract readonly timers: RoleTimersRepository
    protected abstract applyTimer(member: GuildMember, timer: RoleTimer): Promise<void>
    private checking = false

    async init(): Promise<void> {
        this.bot.client.on("guildMemberUpdate", (before, after) => {
            if (after.guild.id !== this.bot.config.bot.guildId) return
            try {
                for (const id of before.roles.cache.keys()) {
                    if (!after.roles.cache.has(id)) this.timers.cancel(after.id, id)
                }
                this.rolesAdded(before, after)
            } catch (error) {
                Logger.error(`${this.constructor.name}: update for ${after.id}: ${error}`)
            }
        })
        await this.checkRoles()
        setInterval(() => void this.checkRoles(), Math.floor(this.bot.config.checkInterval * 3_600_000)).unref()
    }

    protected rolesAdded(before: GuildMember | PartialGuildMember, after: GuildMember): void {}

    async memberLeft(member: GuildMember | PartialGuildMember): Promise<void> {
        if (member.guild.id === this.bot.config.bot.guildId) this.timers.cancelUser(member.id)
    }

    async checkRoles(now = Date.now()): Promise<void> {
        const guild = this.bot.guild
        if (!guild || this.checking) return
        this.checking = true
        try {
            for (const timer of this.timers.due(now)) {
                try {
                    const member = await guild.members.fetch({ user: timer.userId, force: true })
                    if (!member || !this.timers.isCurrent(timer)) continue
                    if (member.roles.cache.has(timer.roleId)) await this.applyTimer(member, timer)
                    // A confirmed missing source also cancels the job, never granting replacements.
                    this.timers.complete(timer)
                } catch (error) {
                    Logger.error(`${this.constructor.name}: ${timer.userId}/${timer.roleId}: ${error}`)
                }
            }
        } catch (error) {
            Logger.error(`${this.constructor.name}: checking timers: ${error}`)
        } finally {
            this.checking = false
        }
    }
}

export default class JoinRoles extends TimedRoles {
    protected readonly timers = this.bot.db.joinRoles

    async memberJoined(member: GuildMember): Promise<void> {
        if (member.guild.id !== this.bot.config.bot.guildId) return
        const { roles, expires, duration } = this.bot.config.joinRoles
        for (const id of new Set(roles)) {
            try {
                if (member.roles.cache.has(id) || this.timers.get(member.id, id)) continue
                await member.roles.add(id)
                if (expires) {
                    const now = Date.now()
                    this.timers.schedule(member.id, id, now, now + Math.round(duration * 86_400_000))
                }
            } catch (error) {
                Logger.error(`joinRoles: assigning ${id} to ${member.id}: ${error}`)
            }
        }
    }

    protected async applyTimer(member: GuildMember, timer: RoleTimer): Promise<void> {
        await member.roles.remove(timer.roleId)
    }

    async contextInteraction(interaction: Interaction): Promise<void> {}
}
