import { openDatabase } from "./database/database"
import { Bot } from "./modules/bot"
import Exile from "./modules/exile"
import joinRoles from "./modules/joinRoles"
import PersistentRoles from "./modules/persistentRoles"
import switchingRoles from "./modules/switchingRoles"
import Warns from "./modules/warns"
import loadConfig from "./utils/config"

const config = loadConfig()
const db = openDatabase(config.bot.guildId)
process.once("exit", () => db.close())
const bot = new Bot(config, db)

if (config.joinRoles.enabled) {
	bot.addModule(joinRoles)
}

if (config.moderation.warn.enabled) {
	bot.addModule(Warns)
}

if (config.switchingRoles.enabled) {
	bot.addModule(switchingRoles)
}

if (config.persistentRoles.enabled) {
	bot.addModule(PersistentRoles)
}

if (config.moderation.exile.enabled) {
	bot.addModule(Exile)
}

try {
	await bot.init()
} catch (error) {
	console.error("Custos startup failed:", error)
	process.exit(1)
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, async () => {
		await bot.client.destroy()
		process.exit(0)
	})
}
