import type { GuildMember, Interaction, PartialGuildMember, Role } from "discord.js"
import { ApplicationCommandType, MessageFlags } from "discord.js"
import Locale from "../utils/locale"
import Logger from "../utils/logger"
import { BotModule } from "./bot"

const commands = ["Exile add", "Exile remove", "Exile info"]

export default class Exile extends BotModule {
    private readonly roles: Role[] = []
    private readonly busy = new Set<string>()

    public async init(): Promise<void> {
        const guild = this.bot.guild
        if (!guild) return
        for (const id of new Set(this.config.moderation.exile.roles)) {
            const role = await guild.roles.fetch(id)
            if (role) this.roles.push(role)
            else Logger.warn(`exile: Failed to fetch role ${id}`)
        }
        await Promise.all(commands.map(name => guild.commands.create({ name, type: ApplicationCommandType.User })))
    }

    public async contextInteraction(interaction: Interaction): Promise<void> {
        if (!interaction.isUserContextMenuCommand() || !commands.includes(interaction.commandName)) return
        let content: string
        try {
            content = await this.command(interaction.commandName, interaction.user.id, interaction.targetId)
        } catch (error) {
            Logger.error(`exile: ${interaction.commandName} failed: ${error}`)
            content = "Unable to complete exile action"
        }
        await interaction.reply({ content, flags: MessageFlags.Ephemeral })
    }

    private async command(name: string, actorId: string, targetId: string): Promise<string> {
        const guild = this.bot.guild
        const actor = await guild?.members.fetch(actorId)
        if (!actor || !this.bot.isModerator(actor)) return Locale.noPermission
        if (this.busy.has(targetId)) return "Exile update in progress, please retry"
        this.busy.add(targetId)
        try {
            const exiles = this.bot.db.exiles
            if (name === "Exile info") {
                const active = exiles.getActive(targetId)
                return active ? `Exiled since <t:${Math.floor(active.created_at / 1000)}:F>` : "User is not exiled"
            }

            const member = await guild?.members.fetch(targetId)
            if (!member) return "Target member does not exist"
            if (!this.roles.length) return "No exile roles available"
            if (name === "Exile remove") {
                const active = exiles.getActive(targetId)
                if (!active) return "User is not exiled"
                await member.roles.remove(this.roles)
                exiles.end(active.id, actorId)
                return "User has been readmitted"
            }

            const previous = [...member.roles.cache.keys()].filter(id => id !== guild?.id)
            const exile = exiles.add(targetId, actorId, previous)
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

    public async memberJoined(_member: GuildMember): Promise<void> {}
    public async memberLeft(_member: GuildMember | PartialGuildMember): Promise<void> {}
}
