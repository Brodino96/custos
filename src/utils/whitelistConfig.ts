import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import example from "../../whitelist.example.json"
import { DiagnosticError } from "./logger"
import schema from "../../whitelist.schema.json"
import { parseModerationDuration } from "./duration"
import { isSnowflake, type ConfigType } from "./parseConfig"
import { validateWhitelistRoles } from "./roles"

export interface WhitelistConfig {
    staffRoles: string[]
    probationRoleId: string
    fullRoleId: string
    probationMs: number
    reapplyCooldownMs: number
    applicationChannelId: string
    reviewChannelId: string
    panel: { title: string, description: string }
    form: {
        title: string
        fields: Array<{
            id: string
            type: "text" | "paragraph" | "select"
            label: string
            description?: string
            required: boolean
            options?: string[]
            maxLength?: number
        }>
    }
}

const file = "./config/whitelist.json"
const placeholders = new Set(["100000000000000001", example.probationRoleId, example.fullRoleId,
    example.applicationChannelId, example.reviewChannelId])
const fieldSchema = schema.definitions.field.properties
const safeId = new RegExp(fieldSchema.id.pattern)

function invalid(path: string, message: string): never {
    throw new DiagnosticError(`${file}: ${path}: ${message}`)
}

function section(value: unknown, path: string, properties: object): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) invalid(path, "expected an object")
    for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) invalid(`${path}.${key}`, "unknown setting")
    }
    return value as Record<string, unknown>
}

function text(value: unknown, path: string, limit: number): string {
    if (typeof value !== "string" || !value.trim() || value.length > limit) {
        invalid(path, `expected nonblank text of at most ${limit} characters`)
    }
    return value
}

function id(value: unknown, path: string): string {
    if (!isSnowflake(value)) invalid(path, "expected a quoted 17–20 digit unsigned 64-bit Discord ID")
    if (placeholders.has(value)) invalid(path, "replace the example ID with your server's ID for this setting")
    return value
}

function duration(value: unknown, path: "probationDuration" | "reapplyCooldown"): number {
    if (path === "reapplyCooldown" && (value === 0 || value === "0" ||
        (typeof value === "string" && /^0+(?:\.0+)?[smhdw]$/.test(value)))) return 0
    if (typeof value === "string" && /^\d+(?:\.\d+)?[smhdw]$/.test(value)) {
        try {
            const ms = parseModerationDuration(value)
            if (ms !== null) return ms
        } catch {
            // Report the setting without suggesting permanent moderation durations.
        }
    }
    invalid(path, "expected a positive duration (e.g. 24h or 30d) ending before year 10000" +
        (path === "reapplyCooldown" ? ", or 0 to disable the cooldown" : ""))
}

type Field = WhitelistConfig["form"]["fields"][number]

function parseField(value: unknown, index: number): Field {
    const path = `form.fields[${index}]`
    const raw = section(value, path, fieldSchema)
    const { id, type, required, options } = raw
    if (typeof id !== "string" || !safeId.test(id) || fieldSchema.id.not.enum.includes(id)) {
        invalid(`${path}.id`, "use a non-reserved ID starting with a letter, then letters, digits, _ or - (100 max)")
    }
    if (type !== "text" && type !== "paragraph" && type !== "select") invalid(`${path}.type`, "expected text, paragraph or select")
    if (typeof required !== "boolean") invalid(`${path}.required`, "expected true or false")
    const field: Field = { id, type, required, label: text(raw.label, `${path}.label`, 45) }
    if (raw.description !== undefined) field.description = text(raw.description, `${path}.description`, 100)
    if (type === "select") {
        if (raw.maxLength !== undefined) invalid(`${path}.maxLength`, "not allowed for select")
        if (!Array.isArray(options) || !options.length || options.length > 25) invalid(`${path}.options`, "expected 1–25 options")
        field.options = options.map((option, i) => text(option, `${path}.options[${i}]`, 100).trim())
        if (new Set(field.options).size !== options.length) invalid(`${path}.options`, "duplicate option")
    } else {
        if (options !== undefined) invalid(`${path}.options`, "only allowed for select")
        const limit = raw.maxLength === undefined ? 800 : raw.maxLength
        if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 800) {
            invalid(`${path}.maxLength`, "expected an integer from 1 to 800")
        }
        field.maxLength = limit
    }
    return field
}

function parseWhitelist(input: unknown, config: ConfigType): WhitelistConfig {
    const root = section(input, "root", schema.properties)
    if (root.$schema !== undefined && typeof root.$schema !== "string") invalid("$schema", "expected a string")
    const applicationChannelId = id(root.applicationChannelId, "applicationChannelId")
    const moderators = config.moderation.moderatorRoles
    if (!moderators.length) invalid("staffRoles", "set moderation.moderatorRoles in config.json to enable dashboard actions")
    const staff = root.staffRoles === undefined ? moderators : root.staffRoles
    if (!Array.isArray(staff) || !staff.length) invalid("staffRoles", "expected at least one moderator role")
    const staffRoles = staff.map((role, i) => id(role, `staffRoles[${i}]`))
    if (staffRoles.some(role => !moderators.includes(role))) {
        invalid("staffRoles", "only moderation.moderatorRoles can review applications; omit staffRoles to use all moderators")
    }
    if (new Set(staffRoles).size !== staffRoles.length) invalid("staffRoles", "duplicate role ID")
    const reviewChannelId = id(root.reviewChannelId, "reviewChannelId")
    if (reviewChannelId === applicationChannelId) invalid("reviewChannelId", "must differ from applicationChannelId")

    const panel = section(root.panel, "panel", schema.properties.panel.properties)
    const form = section(root.form, "form", schema.properties.form.properties)
    if (!Array.isArray(form.fields) || !form.fields.length || form.fields.length > 5) invalid("form.fields", "expected 1–5 fields")
    const fields = form.fields.map(parseField)
    if (new Set(fields.map(field => field.id)).size !== fields.length) invalid("form.fields", "duplicate field id")

    const result: WhitelistConfig = {
        staffRoles,
        probationRoleId: id(root.probationRoleId, "probationRoleId"),
        fullRoleId: id(root.fullRoleId, "fullRoleId"),
        probationMs: duration(root.probationDuration, "probationDuration"),
        reapplyCooldownMs: duration(root.reapplyCooldown, "reapplyCooldown"),
        applicationChannelId, reviewChannelId,
        panel: { title: text(panel.title, "panel.title", 256), description: text(panel.description, "panel.description", 4096) },
        form: { title: text(form.title, "form.title", 45), fields },
    }
    validateWhitelistRoles(config, result)
    return result
}

export function loadWhitelistConfig(config: ConfigType): WhitelistConfig {
    if (!config.whitelist.enabled) throw new Error("config.json: whitelist.enabled is false; skip loading whitelist.json")
    if (!existsSync(file)) {
        mkdirSync("./config", { recursive: true, mode: 0o700 })
        const template = { ...example, $schema: "../whitelist.schema.json" }
        writeFileSync(file, JSON.stringify(template, null, 4) + "\n", { flag: "wx", mode: 0o600 })
        throw new DiagnosticError(`Created ${file}. Replace the example role and channel IDs, review the form, then restart Custos.`)
    }
    const contents = readFileSync(file, "utf8")
    let input: unknown
    try {
        input = JSON.parse(contents.replace(/^\uFEFF/, ""))
    } catch {
        throw new DiagnosticError(`${file}: invalid JSON; check quotes, commas and braces`)
    }
    return parseWhitelist(input, config)
}
