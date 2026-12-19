import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import configExample from "../../config.example.json"
import Logger from "./logger"
import type { DeepReadonly } from "./types/readonly"

export type ConfigType = DeepReadonly<typeof configExample>
const CONFIG_PATH = "./config/config.json"

export default function loadConfig(): ConfigType {
	if (!existsSync(CONFIG_PATH)) {
		mkdirSync("./config", { recursive: true, mode: 0o700 })
		writeFileSync(CONFIG_PATH, JSON.stringify(configExample, null, 4) + "\n", { flag: "wx", mode: 0o600 })
		Logger.error(`Created ${CONFIG_PATH}. Set the Discord token, guild, client and role IDs, then restart Custos.`)
		process.exit(1)
	}

	const file = readFileSync(CONFIG_PATH, "utf8")

	const config = JSON.parse(file) as ConfigType
	if (!config.bot?.token || config.bot.token === configExample.bot.token ||
		config.bot.guildId === configExample.bot.guildId || !/^\d{17,20}$/.test(config.bot.guildId)) {
		throw new Error(`Set bot.token and bot.guildId in ${CONFIG_PATH} before starting Custos.`)
	}
	return config
}
