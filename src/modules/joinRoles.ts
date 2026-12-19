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
    protected abstract get sources(): Iterable<string>

    get tasks(): ScheduledTask[] {
        return [{
            name: this.taskName,
            intervalMs: Math.round(this.config.checkInterval * 3_600_000),
            runOnStart: true,
            run: () => this.checkRoles()
        }]
    }

    async memberUpdated(before: GuildMember | PartialGuildMember, after: GuildMember): Promise<void> {
        if (after.guild.id !== this.config.bot.guildId) return
        await this.bot.withMember(after.id, async () => {
            for (const id of before.roles.cache.keys()) {
                // Temporary removal by moderation is not a new assignment on restoration.
                if (!after.roles.cache.has(id) && !this.bot.restrictsRole(after.id, id)) this.timers.cancel(after.id, id)
            }
            this.rolesAdded?.(before, after)
        })
    }

    async memberLeft(member: GuildMember | PartialGuildMember): Promise<void> {
        if (member.guild.id !== this.config.bot.guildId) return
        await this.bot.withMember(member.id, async () => {
            for (const id of this.sources) {
                if (!this.bot.restrictsRole(member.id, id)) this.timers.cancel(member.id, id)
            }
        })
    }

    async checkRoles(now = Date.now()): Promise<void> {
        for (const timer of this.timers.due(now)) {
            try {
                await this.bot.withMember(timer.userId, () => this.processTimer(timer, now))
            } catch (error) {
                Logger.error(`${this.taskName}: ${timer.userId}/${timer.roleId}: ${error}`)
            }
        }
    }

    // Called inside withMember by both the scheduler and /updaterole.
    protected async processTimer(timer: RoleTimer, now: number): Promise<boolean> {
        if (timer.dueAt > now || !this.timers.isCurrent(timer)) return false
        if (this.bot.restrictsRole(timer.userId, timer.roleId)) return false
        const member = await this.bot.guild.members.fetch({ user: timer.userId, force: true })
        if (!member || !this.timers.isCurrent(timer)) return false
        // A confirmed missing source cancels the job without granting replacements.
        const present = member.roles.cache.has(timer.roleId)
        if (present && !await this.applyTimer(member, timer)) return false
        this.timers.complete(timer)
        return present
    }
}

export default class JoinRoles extends TimedRoles {
    protected readonly taskName = "joinRoles.checkRoles"
    protected readonly timers = this.bot.db.joinRoles

    protected get sources() { return this.config.joinRoles.roles }

    ownsRole(_userId: string, roleId: string): boolean {
        return this.sources.includes(roleId)
    }

    async memberJoined(member: GuildMember): Promise<void> {
        if (member.guild.id !== this.config.bot.guildId) return
        await this.bot.withMember(member.id, () => this.grant(member))
    }

    private async grant(member: GuildMember): Promise<void> {
        const { roles, expires, duration } = this.config.joinRoles
        for (const id of new Set(roles)) {
            try {
                if (this.bot.restrictsRole(member.id, id) || member.roles.cache.has(id) || this.timers.get(member.id, id)) continue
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
