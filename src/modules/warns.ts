import type { GuildMember, Interaction, PartialGuildMember, Role } from "discord.js"
import { ApplicationCommandType, MessageFlags } from "discord.js"
import Logger from "../utils/logger"
import { BotModule } from "./bot"

const commands = ["Remove Warn", "Add Warn"]

export default class Warns extends BotModule {
    private readonly roles: Role[] = []
    // Don't let an expiry sweep race a command while waiting for Discord.
    private readonly busy = new Set<string>()

    public async init(): Promise<void> {
        const guild = this.bot.guild
        if (!guild) return
        for (const id of new Set(this.config.moderation.warn.roles)) {
            const role = await guild.roles.fetch(id)
            if (role) this.roles.push(role)
            else Logger.warn(`warns: Failed to fetch role ${id}`)
        }
        await Promise.all(commands.map(name => guild.commands.create({ name, type: ApplicationCommandType.User })))

        if (this.config.moderation.warn.canExpire) {
            await this.checkRoles()
            setInterval(() => void this.checkRoles(), Math.floor(this.config.checkInterval * 3_600_000)).unref()
        }
    }

    public async contextInteraction(interaction: Interaction): Promise<void> {
        if (!interaction.isUserContextMenuCommand() || !commands.includes(interaction.commandName)) return
        let content: string
        try {
            content = await this.command(interaction.commandName, interaction.user.id, interaction.targetId)
        } catch (error) {
            Logger.error(`warns: ${interaction.commandName} failed: ${error}`)
            content = "Unable to complete warning action"
        }
        await interaction.reply({ content, flags: MessageFlags.Ephemeral })
    }

    private async command(name: string, actorId: string, targetId: string): Promise<string> {
        const guild = this.bot.guild
        const actor = await guild?.members.fetch(actorId)
        if (!actor || (!this.bot.isModerator(actor) && !actor.permissions.has("Administrator"))) {
            return "You don't have permissions to use this command"
        }
        if (this.busy.has(targetId)) return "Warning update in progress, please retry"
        this.busy.add(targetId)
        try {
            const target = await guild?.members.fetch(targetId)
            if (!target) return "Target member does not exist"
            const member = this.config.moderation.warn.canExpire ? await this.expire(target, Date.now()) : target
            if (name === "Add Warn") return await this.addWarn(member, actorId)

            const warnings = this.bot.db.warnings
            const [oldest] = warnings.list(targetId)
            if (!oldest) return "User has no warn"
            const role = this.roles.find(role => member.roles.cache.has(role.id))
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
        const warning = warnings.add(member.id, actorId, this.roles.length, now, expiresAt)
        if (!warning) {
            if (!ban.enabled) return "Max number of warn reached! Unable to assign another"
            await member.ban({ reason: ban.banMessage })
            warnings.clear(member.id)
            return "Max number of warn reached, user banned"
        }

        try {
            const role = this.roles.find(role => !member.roles.cache.has(role.id))
            if (role) await member.roles.add(role)
        } catch (error) {
            warnings.remove(warning.id)
            throw error
        }
        return "User warned"
    }

    public async memberJoined(member: GuildMember): Promise<void> {
        if (this.busy.has(member.id)) return
        this.busy.add(member.id)
        try {
            if (this.config.moderation.warn.canExpire) member = await this.expire(member, Date.now())
            const count = this.bot.db.warnings.list(member.id).length
            const missing = this.roles.filter(role => !member.roles.cache.has(role.id))
            const held = this.roles.length - missing.length
            for (const role of missing.slice(0, Math.max(0, count - held))) {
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
                const member = await this.bot.guild?.members.fetch(id)
                if (member) await this.expire(member, now)
            } catch (error) {
                Logger.error(`warns: Expiry pending for ${id}: ${error}`)
            } finally {
                this.busy.delete(id)
            }
        }
    }

    public async memberLeft(_member: GuildMember | PartialGuildMember): Promise<void> {}
}
