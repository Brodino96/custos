import type { Guild, GuildMember, Interaction, PartialGuildMember } from "discord.js"
import { Client } from "discord.js"
import type { CustosDatabase } from "../database/database"
import type { ConfigType } from "../utils/config"
import Logger from "../utils/logger"

export class Bot {

	public client: Client
	public guild: Guild | undefined
	public modules: BotModule[] = []
	public config: ConfigType

	constructor(config: ConfigType, public readonly db: CustosDatabase) {
		this.config = config
		this.client = new Client({
			intents: ["Guilds", "GuildMessages", "GuildMembers", "MessageContent"],
		})
	}

	/**
	 * Initializes the bot
	 */
	public async init() {

		await this.client.login(this.config.bot.token)
		this.guild = await this.client.guilds.fetch(this.config.bot.guildId)
		await Promise.all(this.modules.map(module => module.init()))
		this.registerEvents()
		Logger.success(`Bot ready! Logged in as ${this.client.user?.tag}`)
	}

	/**
	 * Registers the various discord events
	 */
	private registerEvents() {

		const guildId = this.config.bot.guildId
		this.client.on("guildMemberAdd", member => {
			if (member.guild.id === guildId) return this.dispatch(module => module.memberJoined(member))
		})

		this.client.on("guildMemberRemove", member => {
			if (member.guild.id === guildId) return this.dispatch(module => module.memberLeft(member))
		})

		this.client.on("interactionCreate", interaction => {
			if (interaction.guildId === guildId) return this.dispatch(module => module.contextInteraction(interaction))
		})
	}

	/**
	 * Checks if the user passed is a moderator
	 * @param member Discord user
	 */
	public isModerator(member: GuildMember | PartialGuildMember) {
		for (const role of this.config.moderation.moderatorRoles) {
			if (member.roles.cache.has(role)) {
				return true
			}
		}
		return false
	}

	// Run handlers for one event in order so role updates don't compete.
	private async dispatch(handle: (module: BotModule) => Promise<void>) {
		for (const module of this.modules) {
			try {
				await handle(module)
			} catch (error) {
				Logger.error(`${module.constructor.name}: ${error}`)
			}
		}
	}

	/**
	 * Adds a module to the bot  
	 * Ask [Dreaming-Codes](https://github.com/Dreaming-Codes) if you want to know how it works
	 */
	public addModule(module: new (bot: Bot, config: ConfigType) => BotModule) {
		this.modules.push(new module(this, this.config))
	}

}

export abstract class BotModule {
	
	protected bot: Bot
	protected config: ConfigType

	constructor(bot: Bot, config: ConfigType) {
		this.bot = bot
		this.config = config
	}

	abstract init(): Promise<void>

	abstract memberJoined(member: GuildMember): Promise<void>
	abstract memberLeft(member: GuildMember | PartialGuildMember): Promise<void>
	abstract contextInteraction(interaction: Interaction): Promise<void>
}
