import type { GuildMember, PartialGuildMember } from "discord.js"
import { BotModule } from "../core/module"
import Logger from "../utils/logger"

export default class PersistentRoles extends BotModule {
    readonly snapshotBeforeLeave = true

    private eligible(userId: string, id: string): boolean {
        return id !== this.config.bot.guildId && !this.bot.ownsRole(userId, id) && !this.bot.restrictsRole(userId, id)
    }

    async memberJoined(member: GuildMember): Promise<void> {
        if (!this.config.persistentRoles.enabled || member.guild.id !== this.config.bot.guildId) return
        await this.bot.withMember(member.id, () => this.restore(member))
    }

    private async restore(member: GuildMember): Promise<void> {
        const snapshots = this.bot.db.persistentRoles
        const snapshot = snapshots.list(member.id)
        // A failed unrelated grant must not leave a restricted role for a later retry.
        const allowed = snapshot.filter(id => !this.bot.restrictsRole(member.id, id))
        if (allowed.length !== snapshot.length) snapshots.replace(member.id, allowed)
        let failed = false
        for (const id of allowed) {
            if (!this.eligible(member.id, id) || member.roles.cache.has(id)) continue
            try {
                const role = await member.guild.roles.fetch(id)
                if (!role) {
                    failed = true
                    Logger.warn(`Role ${id} not found for user ${member.id}`, "PersistentRoles")
                    continue
                }
                if (!role.managed) {
                    await member.roles.add(id, "Restoring persistent roles")
                    Logger.debug(`Restored role ${id} for user ${member.id}`, "PersistentRoles")
                }
            } catch (error) {
                failed = true
                Logger.error(`Restore failed for role ${id} and user ${member.id}; snapshot retained`, "PersistentRoles", error)
            }
        }
        if (!failed) snapshots.clear(member.id)
    }

    async memberLeft(member: GuildMember | PartialGuildMember): Promise<void> {
        if (!this.config.persistentRoles.enabled || member.guild.id !== this.config.bot.guildId) return
        if (member.partial || !member.roles) return
        await this.bot.withMember(member.id, async () => {
            const ids = [...member.roles.cache.values()]
                .filter(role => !role.managed && this.eligible(member.id, role.id))
                .map(role => role.id)
            this.bot.db.persistentRoles.replace(member.id, ids)
        })
    }
}
