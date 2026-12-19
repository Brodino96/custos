import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import configExample from "../../config.example.json"
import { loadLanguage } from "../localization"
import { DiagnosticError } from "./logger"
import { parseConfig, type ConfigType } from "./parseConfig"

export type { ConfigType } from "./parseConfig"
const CONFIG_PATH = "./config/config.json"

export default function loadConfig(): ConfigType {
	if (!existsSync(CONFIG_PATH)) {
		mkdirSync("./config", { recursive: true, mode: 0o700 })
		const template = { ...configExample, $schema: "../config.schema.json" }
		writeFileSync(CONFIG_PATH, JSON.stringify(template, null, 4) + "\n", { flag: "wx", mode: 0o600 })
		const t = loadLanguage("en")
		throw new DiagnosticError(t("startup.created", { path: CONFIG_PATH }))
	}

	const file = readFileSync(CONFIG_PATH, "utf8")

	let input: unknown
	try {
		input = JSON.parse(file.replace(/^\uFEFF/, ""))
	} catch {
		// JSON parser messages can include fragments of the bot token.
		throw new DiagnosticError(`${CONFIG_PATH}: invalid JSON; check quotes, commas and braces`)
	}
	return parseConfig(input, process.env.DISCORD_TOKEN)
}
