import { openDatabase } from "./database/database"
import { Bot } from "./core/bot"
import { loadLanguage } from "./localization"
import Exile from "./modules/exile"
import JoinRoles from "./modules/joinRoles"
import PersistentRoles from "./modules/persistentRoles"
import SwitchingRoles from "./modules/switchingRoles"
import Warns from "./modules/warns"
import loadConfig from "./utils/config"

const config = loadConfig()
const t = loadLanguage(config.lang)
const db = openDatabase(config.bot.guildId)
const bot = new Bot(config, db, undefined, t)

async function shutdown() {
	try {
		await bot.shutdown()
	} catch (error) {
		console.error("Custos shutdown failed:", error)
		process.exitCode = 1
	}
}

process.once("SIGINT", shutdown)
process.once("SIGTERM", shutdown)

try {
	if (config.moderation.exile.enabled) bot.addModule(Exile)
	if (config.joinRoles.enabled) bot.addModule(JoinRoles)
	if (config.moderation.warn.enabled) bot.addModule(Warns)
	if (config.switchingRoles.enabled) bot.addModule(SwitchingRoles)
	if (config.persistentRoles.enabled) bot.addModule(PersistentRoles)
	await bot.init()
} catch (error) {
	console.error("Custos startup failed:", error)
	process.exitCode = 1
	await shutdown()
}
