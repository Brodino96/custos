import type { GuildMember, PartialGuildMember } from "discord.js"
import { BotModule } from "../core/module"
import type { ScheduledTask } from "../core/scheduler"
import type { RoleTimer } from "../database/repositories/joinRoles"
import Logger from "../utils/logger"

export default class JoinRoles extends BotModule {
    private readonly taskName = "joinRoles.checkRoles"
    private readonly timers = this.bot.db.joinRoles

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
        })
    }

    async memberLeft(member: GuildMember | PartialGuildMember): Promise<void> {
        if (member.guild.id !== this.config.bot.guildId) return
        await this.bot.withMember(member.id, async () => {
            for (const id of this.config.joinRoles.roles) {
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

    private async processTimer(timer: RoleTimer, now: number): Promise<void> {
        if (timer.dueAt > now || !this.timers.isCurrent(timer)) return
        if (this.bot.restrictsRole(timer.userId, timer.roleId)) return
        const member = await this.bot.guild.members.fetch({ user: timer.userId, force: true })
        if (!member || !this.timers.isCurrent(timer)) return
        if (member.roles.cache.has(timer.roleId)) await member.roles.remove(timer.roleId)
        this.timers.complete(timer)
    }

    ownsRole(_userId: string, roleId: string): boolean {
        return this.config.joinRoles.roles.includes(roleId)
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
}
