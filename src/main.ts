import { openDatabase } from "./database/database"
import { Bot } from "./core/bot"
import { loadLanguage } from "./localization"
import Exile from "./modules/exile"
import JoinRoles from "./modules/joinRoles"
import PersistentRoles from "./modules/persistentRoles"
import Warns from "./modules/warns"
import Whitelist from "./modules/whitelist"
import loadConfig from "./utils/config"
import { loadWhitelistConfig } from "./utils/whitelistConfig"
import Logger from "./utils/logger"

let bot: Bot | undefined
let phase = "Config"

async function shutdown() {
	try {
		Logger.info("Stopping; draining pending operations", "Core")
		await bot?.shutdown()
		Logger.info("Shutdown complete", "Core")
	} catch (error) {
		Logger.error("Shutdown failed", "Core", error)
		process.exitCode = 1
	}
}

try {
	Logger.info(`Starting Custos on Bun ${Bun.version}`, "Core")
	const config = loadConfig()
	Logger.setToken(config.bot.token)
	const t = loadLanguage(config.lang)
	const whitelist = config.whitelist.enabled ? loadWhitelistConfig(config) : undefined
	Logger.debug(`Loaded settings guild=${config.bot.guildId} lang=${config.lang}`, phase)
	phase = "Database"
	const db = openDatabase(config.bot.guildId)
	phase = "Core"
	bot = new Bot(config, db, undefined, t)
	process.once("SIGINT", shutdown)
	process.once("SIGTERM", shutdown)
	if (config.moderation.exile.enabled) bot.addModule(Exile)
	if (config.joinRoles.enabled) bot.addModule(JoinRoles)
	if (config.moderation.warn.enabled) bot.addModule(Warns)
	if (whitelist) bot.addModule(Whitelist, whitelist)
	if (config.persistentRoles.enabled) bot.addModule(PersistentRoles)
	await bot.init()
} catch (error) {
	Logger.fatal("Startup failed", phase, error)
	process.exitCode = 1
	if (bot) await shutdown()
}
