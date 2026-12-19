import type { GuildMember, Role, UserContextMenuCommandInteraction } from "discord.js"
import { ApplicationCommandType } from "discord.js"
import type { Command } from "../core/commandRegistry"
import { BotModule } from "../core/module"
import type { ScheduledTask } from "../core/scheduler"
import Logger from "../utils/logger"

export default class Warns extends BotModule {
    readonly commands: Command[] = ["Remove Warn", "Add Warn"].map<Command>(name => ({
        data: { type: ApplicationCommandType.User, name },
        execute: async (interaction: UserContextMenuCommandInteraction) => this.command(name, interaction.user.id, interaction.targetId)
    }))

    get tasks(): ScheduledTask[] {
        if (!this.config.moderation.warn.canExpire) return []
        return [{
            name: "warnings.expiration",
            intervalMs: Math.round(this.config.checkInterval * 3_600_000),
            runOnStart: true,
            run: () => this.checkRoles()
        }]
    }

    private readonly roles: Role[] = []
    // Don't let an expiry sweep race a command while waiting for Discord.
    private readonly busy = new Set<string>()

    public async init(): Promise<void> {
        const guild = this.bot.guild
        for (const id of new Set(this.config.moderation.warn.roles)) {
            const role = await guild.roles.fetch(id)
            if (role) this.roles.push(role)
            else Logger.warn(`warns: Failed to fetch role ${id}`)
        }
    }

    private async command(name: string, actorId: string, targetId: string): Promise<string> {
        const guild = this.bot.guild
        const actor = await guild.members.fetch(actorId)
        if (!actor || !this.bot.permissions.canWarn(actor)) {
            return "You don't have permissions to use this command"
        }
        if (this.busy.has(targetId)) return "Warning update in progress, please retry"
        this.busy.add(targetId)
        try {
            const target = await guild.members.fetch(targetId)
            if (!target) return "Target member does not exist"
            if (!this.bot.permissions.canModerate(actor, target)) return "Cannot moderate this member"
            const member = this.config.moderation.warn.canExpire ? await this.expire(target, Date.now()) : target
            if (name === "Add Warn") return await this.addWarn(member, actorId)

            const warnings = this.bot.db.warnings
            const [oldest] = warnings.list(targetId)
            if (!oldest) return "User has no warn"
            const role = this.roles.find(role => member.roles.cache.has(role.id))
            if (role && !role.editable) return "Cannot edit warning role"
            if (role) await member.roles.remove(role)
            warnings.remove(oldest.id)
            return "Warn removed"
        } finally {
            this.busy.delete(targetId)
        }
    }

    private async addWarn(member: GuildMember, actorId: string): Promise<string> {
        if (!this.roles.length) return "No warning roles available"
        const warnings = this.bot.db.warnings
        const { canExpire, expiresAfter, ban } = this.config.moderation.warn
        const now = Date.now()
        const expiresAt = canExpire ? now + Math.round(expiresAfter * 86_400_000) : null
        const role = this.roles.find(role => !member.roles.cache.has(role.id))
        if (role && !role.editable) return "Cannot edit warning role"
        const warning = warnings.add(member.id, actorId, this.roles.length, now, expiresAt)
        if (!warning) {
            if (!ban.enabled) return "Max number of warn reached! Unable to assign another"
            if (!this.bot.permissions.canBan(member)) return "Cannot ban this member"
            await member.ban({ reason: ban.banMessage })
            warnings.clear(member.id)
            return "Max number of warn reached, user banned"
        }

        try {
            if (role) await member.roles.add(role)
        } catch (error) {
            warnings.remove(warning.id)
            throw error
        }
        return "User warned"
    }

    public async memberJoined(member: GuildMember): Promise<void> {
        if (this.busy.has(member.id) || !this.bot.permissions.canManageRoles(member)) return
        this.busy.add(member.id)
        try {
            if (this.config.moderation.warn.canExpire) member = await this.expire(member, Date.now())
            const count = this.bot.db.warnings.list(member.id).length
            const missing = this.roles.filter(role => !member.roles.cache.has(role.id))
            const held = this.roles.length - missing.length
            for (const role of missing.slice(0, Math.max(0, count - held))) {
                if (!role.editable) throw new Error(`Cannot edit warning role ${role.id}`)
                await member.roles.add(role)
            }
        } catch (error) {
            Logger.error(`warns: Could not reapply warnings for ${member.id}: ${error}`)
        } finally {
            this.busy.delete(member.id)
        }
    }

    private async expire(member: GuildMember, now: number): Promise<GuildMember> {
        const warnings = this.bot.db.warnings
        const rows = warnings.list(member.id)
        const due = rows.filter(row => row.expires_at !== null && row.expires_at <= now)
        if (!due.length) return member

        // A retry or rejoin may already have fewer roles. Keep enough for unexpired warnings.
        const held = this.roles.filter(role => member.roles.cache.has(role.id))
        const excess = Math.max(0, held.length - (rows.length - due.length))
        const remove = held.slice(0, Math.min(excess, due.length))
        if (remove.some(role => !role.editable)) throw new Error("Cannot edit expired warning roles")
        if (remove.length) member = await member.roles.remove(remove, "Warn expired")
        for (const row of due) warnings.remove(row.id)
        return member
    }

    public async checkRoles(): Promise<void> {
        const now = Date.now()
        let users: string[]
        try {
            users = this.bot.db.warnings.dueUsers(now)
        } catch (error) {
            Logger.error(`warns: Could not list expired warnings: ${error}`)
            return
        }
        for (const id of users) {
            if (this.busy.has(id)) continue
            this.busy.add(id)
            try {
                const member = await this.bot.guild.members.fetch(id)
                if (member && this.bot.permissions.canManageRoles(member)) await this.expire(member, now)
            } catch (error) {
                Logger.error(`warns: Expiry pending for ${id}: ${error}`)
            } finally {
                this.busy.delete(id)
            }
        }
    }
}
