import type { Role, UserContextMenuCommandInteraction } from "discord.js"
import { ApplicationCommandType } from "discord.js"
import type { Command } from "../core/commandRegistry"
import { BotModule } from "../core/module"
import Locale from "../utils/locale"
import Logger from "../utils/logger"

export default class Exile extends BotModule {
    readonly commands: Command[] = ["Exile add", "Exile remove", "Exile info"].map<Command>(name => ({
        data: { type: ApplicationCommandType.User, name },
        execute: async (interaction: UserContextMenuCommandInteraction) => this.command(name, interaction.user.id, interaction.targetId)
    }))

    private readonly roles: Role[] = []
    private readonly busy = new Set<string>()

    public async init(): Promise<void> {
        const guild = this.bot.guild
        for (const id of new Set(this.config.moderation.exile.roles)) {
            const role = await guild.roles.fetch(id)
            if (role) this.roles.push(role)
            else Logger.warn(`exile: Failed to fetch role ${id}`)
        }
    }

    private async command(name: string, actorId: string, targetId: string): Promise<string> {
        const guild = this.bot.guild
        const actor = await guild.members.fetch(actorId)
        if (!actor || !this.bot.permissions.isModerator(actor)) return Locale.noPermission
        if (this.busy.has(targetId)) return "Exile update in progress, please retry"
        this.busy.add(targetId)
        try {
            const exiles = this.bot.db.exiles
            if (name === "Exile info") {
                const active = exiles.getActive(targetId)
                return active ? `Exiled since <t:${Math.floor(active.created_at / 1000)}:F>` : "User is not exiled"
            }

            const member = await guild.members.fetch(targetId)
            if (!member) return "Target member does not exist"
            if (!this.bot.permissions.canModerate(actor, member)) return "Cannot moderate this member"
            if (!this.roles.length) return "No exile roles available"
            if (this.roles.some(role => !role.editable)) return "Cannot edit exile roles"
            if (name === "Exile remove") {
                const active = exiles.getActive(targetId)
                if (!active) return "User is not exiled"
                await member.roles.remove(this.roles)
                exiles.end(active.id, actorId)
                return "User has been readmitted"
            }

            const previous = [...member.roles.cache.values()].filter(role => role.id !== guild.id)
            if (this.config.moderation.exile.stripRoles && previous.some(role => !role.editable)) {
                return "Cannot strip uneditable roles"
            }
            const exile = exiles.add(targetId, actorId, previous.map(role => role.id))
            if (!exile) return "User is already exiled"
            try {
                // Replace in one Discord request so a failed add can't leave the user stripped.
                if (this.config.moderation.exile.stripRoles) await member.roles.set(this.roles)
                else await member.roles.add(this.roles)
            } catch (error) {
                exiles.end(exile.id, actorId)
                throw error
            }
            return "User has been exiled"
        } finally {
            this.busy.delete(targetId)
        }
    }
}
