import type { GuildMember, PartialGuildMember } from "discord.js"
import { BotModule } from "../core/module"
import Logger from "../utils/logger"

export default class PersistentRoles extends BotModule {
    private eligible(id: string): boolean {
        const { bot, moderation, joinRoles } = this.config
        return id !== bot.guildId && !moderation.warn.roles.includes(id)
            && !(joinRoles.expires && joinRoles.roles.includes(id))
    }

    async memberJoined(member: GuildMember): Promise<void> {
        if (!this.config.persistentRoles.enabled || member.guild.id !== this.config.bot.guildId) return
        const snapshots = this.bot.db.persistentRoles
        let failed = false
        for (const id of snapshots.list(member.id)) {
            if (!this.eligible(id) || member.roles.cache.has(id)) continue
            try {
                const role = await member.guild.roles.fetch(id)
                if (!role) {
                    failed = true
                    Logger.warn(`persistentRoles: Role ${id} not found`)
                    continue
                }
                if (!role.managed) await member.roles.add(id, "Restoring persistent roles")
            } catch (error) {
                failed = true
                Logger.error(`persistentRoles: restoring ${id} for ${member.id}: ${error}`)
            }
        }
        if (!failed) snapshots.clear(member.id)
    }

    async memberLeft(member: GuildMember | PartialGuildMember): Promise<void> {
        if (!this.config.persistentRoles.enabled || member.guild.id !== this.config.bot.guildId) return
        if (member.partial || !member.roles) return
        const ids = [...member.roles.cache.values()]
            .filter(role => this.eligible(role.id) && !role.managed)
            .map(role => role.id)
        this.bot.db.persistentRoles.replace(member.id, ids)
    }
}
