import type { GuildMember, PartialGuildMember } from "discord.js"
import { BotModule } from "../core/module"
import type { ScheduledTask } from "../core/scheduler"
import type { RoleTimer, RoleTimersRepository } from "../database/repositories/joinRoles"
import Logger from "../utils/logger"

export abstract class TimedRoles extends BotModule {
    protected abstract readonly timers: RoleTimersRepository
    protected abstract readonly taskName: string
    protected abstract applyTimer(member: GuildMember, timer: RoleTimer): Promise<boolean>
    protected rolesAdded?(before: GuildMember | PartialGuildMember, after: GuildMember): void
    private readonly processing = new Set<string>()

    get tasks(): ScheduledTask[] {
        return [{
            name: this.taskName,
            intervalMs: Math.floor(this.config.checkInterval * 3_600_000),
            runOnStart: true,
            run: () => this.checkRoles()
        }]
    }

    async memberUpdated(before: GuildMember | PartialGuildMember, after: GuildMember): Promise<void> {
        if (after.guild.id !== this.config.bot.guildId) return
        for (const id of before.roles.cache.keys()) {
            if (!after.roles.cache.has(id)) this.timers.cancel(after.id, id)
        }
        this.rolesAdded?.(before, after)
    }

    async memberLeft(member: GuildMember | PartialGuildMember): Promise<void> {
        if (member.guild.id === this.config.bot.guildId) this.timers.cancelUser(member.id)
    }

    async checkRoles(now = Date.now()): Promise<void> {
        for (const timer of this.timers.due(now)) {
            try {
                await this.processTimer(timer, now)
            } catch (error) {
                Logger.error(`${this.taskName}: ${timer.userId}/${timer.roleId}: ${error}`)
            }
        }
    }

    protected async processTimer(timer: RoleTimer, now: number): Promise<boolean> {
        // Commands and scheduler ticks can race for the same grant.
        const key = `${timer.userId}:${timer.roleId}`
        if (timer.dueAt > now || this.processing.has(key)) return false
        this.processing.add(key)
        try {
            const member = await this.bot.guild.members.fetch({ user: timer.userId, force: true })
            if (!member || !this.timers.isCurrent(timer)) return false
            // A confirmed missing source cancels the job without granting replacements.
            const applied = member.roles.cache.has(timer.roleId) && await this.applyTimer(member, timer)
            this.timers.complete(timer)
            return applied
        } finally {
            this.processing.delete(key)
        }
    }
}

export default class JoinRoles extends TimedRoles {
    protected readonly taskName = "joinRoles.checkRoles"
    protected readonly timers = this.bot.db.joinRoles

    async memberJoined(member: GuildMember): Promise<void> {
        if (member.guild.id !== this.config.bot.guildId) return
        const { roles, expires, duration } = this.config.joinRoles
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

    protected async applyTimer(member: GuildMember, timer: RoleTimer): Promise<boolean> {
        await member.roles.remove(timer.roleId)
        return true
    }
}
