import { Bot } from "./modules/bot"
import Exile from "./modules/exile"
import joinRoles from "./modules/joinRoles"
import PersistentRoles from "./modules/persistentRoles"
import switchingRoles from "./modules/switchingRoles"
import Warns from "./modules/warns"
import loadConfig from "./utils/config"

const config = loadConfig()
const bot = new Bot(config)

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

await bot.init()