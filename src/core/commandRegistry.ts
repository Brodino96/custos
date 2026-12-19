import { ApplicationCommandType, MessageFlags } from "discord.js"
import type {
	ApplicationCommandOption, ApplicationCommandOptionData, ChatInputCommandInteraction,
	Guild, Interaction, MessageContextMenuCommandInteraction, UserContextMenuCommandInteraction,
} from "discord.js"
import { english, type Translate } from "../localization"
import Logger from "../utils/logger"

type Interactions = {
	[ApplicationCommandType.User]: UserContextMenuCommandInteraction
	[ApplicationCommandType.Message]: MessageContextMenuCommandInteraction
	[ApplicationCommandType.ChatInput]: ChatInputCommandInteraction
}

type CommandData =
	| { type: ApplicationCommandType.User, name: string }
	| { type: ApplicationCommandType.Message, name: string }
	| { type: ApplicationCommandType.ChatInput, name: string, description: string, options?: readonly ApplicationCommandOptionData[] }

type Definition<D extends CommandData> = {
	data: D
	interactive?: false
	execute: (interaction: Interactions[D["type"]]) => Promise<string>
}

type InteractiveCommand = {
	data: Extract<CommandData, { type: ApplicationCommandType.ChatInput }>
	interactive: true
	execute: (interaction: ChatInputCommandInteraction) => Promise<void>
}

export type Command = InteractiveCommand | { [D in CommandData as D["type"]]: Definition<D> }[keyof Interactions]

function key(type: ApplicationCommandType, name: string) {
	return `${type}:${name}`
}

// discord.js compares autocomplete literally, even though omitted and false mean the same thing.
function comparableOptions<T extends ApplicationCommandOptionData>(
	options: readonly T[], current: readonly ApplicationCommandOption[],
): T[] {
	return options.map((option, index) => {
		const existing = current[index]
		if (!existing || option.type !== existing.type) return option
		if ("options" in option && option.options) {
			const nested = "options" in existing ? existing.options : undefined
			return { ...option, options: comparableOptions<ApplicationCommandOptionData>(option.options, nested ?? []) }
		}
		if (!existing.autocomplete && !option.autocomplete) {
			return { ...option, autocomplete: existing.autocomplete }
		}
		return option
	})
}

export class CommandRegistry {
	private readonly commands = new Map<string, Command>()
	constructor(private readonly t: Translate = english) {}

	// Infer the callback from data.type even though the discriminant is nested.
	add<D extends CommandData>(command: Definition<D>): void
	add(command: InteractiveCommand): void
	add(command: Command): void
	add(command: Command): void {
		const id = key(command.data.type, command.data.name)
		if (this.commands.has(id)) throw new Error(`Duplicate command: ${id}`)
		this.commands.set(id, command)
	}

	async sync(guild: Guild): Promise<void> {
		const current = await guild.commands.fetch().catch(error => {
			Logger.error(`Failed to fetch commands for guild ${guild.id}`, "CommandRegistry", error)
			throw error
		})
		const unchanged = current.size === this.commands.size && [...current.values()].every(remote => {
			const data = this.commands.get(key(remote.type, remote.name))?.data
			if (!data) return false
			if (data.type === ApplicationCommandType.ChatInput && data.options) {
				return remote.equals({ ...data, options: comparableOptions(data.options, remote.options) }, true)
			}
			// Leave description absent for menus: Discord returns an empty string.
			return remote.equals(data)
		})
		if (!unchanged) {
			const definitions = [...this.commands.values()].map(command => command.data)
			await guild.commands.set(definitions).catch(error => {
				Logger.error(`Failed to set commands for guild ${guild.id}`, "CommandRegistry", error)
				throw error
			})
		}
		Logger.info(`Synced ${this.commands.size} commands for guild ${guild.id} (${unchanged ? "unchanged" : "updated"})`, "CommandRegistry")
	}

	async handle(interaction: Interaction): Promise<void> {
		if (!interaction.guildId || !interaction.isCommand()) return
		const command = this.commands.get(key(interaction.commandType, interaction.commandName))
		if (!command) return
		const id = key(command.data.type, command.data.name)
		Logger.debug(`Routing command ${id} guild=${interaction.guildId} interaction=${interaction.id}`, "CommandRegistry")
		if (command.interactive) {
			// A modal must be the initial response; the handler owns acknowledgement.
			try {
				await command.execute(interaction as ChatInputCommandInteraction)
			} catch (error) {
				Logger.error(`Failed to execute interactive command ${id}`, "CommandRegistry", error)
			}
			return
		}

		try {
			await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		} catch (error) {
			Logger.error(`Failed to defer command ${id}`, "CommandRegistry", error)
			return
		}

		let content: string
		try {
			// The type in the lookup key pairs this interaction with its handler.
			content = await (command as Definition<CommandData>).execute(interaction as Interactions[keyof Interactions])
		} catch (error) {
			Logger.error(`Failed to execute command ${id}`, "CommandRegistry", error)
			content = this.t("errors.unexpected")
			if (!content.trim() || content.length > 2000) content = english("errors.unexpected")
		}

		try {
			await interaction.editReply(content)
		} catch (error) {
			Logger.error(`Failed to edit reply for command ${id}`, "CommandRegistry", error)
		}
	}
}
