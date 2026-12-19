/** Only use for diagnostics written by Custos, never for caught exception messages. */
export class DiagnosticError extends Error {}

const levels = { debug: 0, info: 1, warn: 2, error: 3, fatal: 4 }
type Level = keyof typeof levels
const hints = new Map<string, string>([
    ["50001", "Missing access; check channel visibility and guild access"],
    ["50013", "Missing permissions; check channel permissions or Manage Roles and role hierarchy"],
    ["50035", "Invalid Discord form body; check component and embed limits"],
    ["10003", "Unknown channel; verify the channel ID"],
    ["10004", "Unknown guild; verify bot.guildId and the bot's membership"],
    ["10007", "Unknown member"], ["10008", "Unknown message"], ["10011", "Unknown role"],
    ["10062", "Unknown interaction; check response latency"], ["40060", "Interaction already acknowledged"],
    ["TokenInvalid", "Invalid Discord token; check DISCORD_TOKEN"],
    ["4014", "Disallowed gateway intents; enable Server Members Intent"],
    ["EACCES", "Permission denied; check file and volume ownership"],
    ["ENOSPC", "No free disk space"], ["SQLITE_BUSY", "Database busy; check for another writer"],
    ["SQLITE_CANTOPEN", "Cannot open SQLite database; check data directory permissions"],
])

function clean(text: string, token: string) {
    if (token) text = text.replaceAll(token, "[redacted]")
    return text.replace(/\b(?:authorization|discord_token|token)["']?\s*[:=]\s*[^,;\r\n]+/gi, "[redacted]")
        .replace(/\b(?:Bot|Bearer)\s+[\w.\-]{16,}/gi, "[redacted]")
        .replace(/\/(webhooks|interactions)\/\d+\/[^\s/?#]+/gi, "/$1/[redacted]")
        .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").slice(0, 2000)
}

// Never serialize errors. Discord REST errors can carry entire submitted forms,
// authorization URLs and private messages in their body, stack header or cause.
function describe(error: unknown, debug: boolean, depth = 0): string {
    if (error instanceof DiagnosticError) return error.message
    if (!error || typeof error !== "object") return "Unknown error"
    const parts = [error instanceof Error && /^[A-Za-z]+Error$/.test(error.name) ? error.name : "Error"]
    if ("code" in error) {
        const code = typeof error.code === "number" ? String(error.code) : error.code
        if (typeof code === "string" && (hints.has(code) || /^(?:\d{1,8}|[A-Z][A-Z_0-9]{1,40})$/.test(code))) {
            parts.push(`code=${code}`)
            const hint = hints.get(code)
            if (hint) parts.push(hint)
        }
    }
    if ("status" in error && Number.isInteger(error.status)) parts.push(`http=${error.status}`)
    if (depth < 2 && error instanceof AggregateError) {
        for (const cause of error.errors.slice(0, 3)) parts.push(describe(cause, debug, depth + 1))
    } else if (depth < 2 && "cause" in error && error.cause instanceof Error) {
        parts.push(describe(error.cause, debug, depth + 1))
    }
    if ((debug || parts.length === 1) && error instanceof Error && typeof error.stack === "string") {
        const locations = error.stack.split("\n").slice(1)
            .flatMap(line => line.match(/^\s*at .*?([\w.-]+\.[cm]?[jt]s:\d+:\d+)\)?$/)?.[1] ?? [])
            .slice(0, debug ? 5 : 1)
        if (locations.length) parts.push(`at ${locations.join(" <- ")}`)
    }
    return parts.join(" ")
}

export function createLogger(level = process.env.LOG_LEVEL, secret = process.env.DISCORD_TOKEN?.trim() ?? "") {
    const requested = level?.trim().toLowerCase() || "info"
    const valid = Object.hasOwn(levels, requested)
    const threshold = valid ? levels[requested as Level] : levels.info
    function write(severity: Level, message: string, scope: string, error?: unknown) {
        if (levels[severity] < threshold) return
        let detail = ""
        if (error !== undefined) {
            try { detail = `: ${describe(error, threshold === levels.debug)}` }
            catch { detail = ": unreadable error" }
        }
        const text = clean(`[${scope}] ${message}${detail}`, secret)
        const line = `${new Date().toISOString()} ${severity.toUpperCase()} ${text}`
        if (levels[severity] >= levels.warn) console.error(line)
        else console.log(line)
    }
    if (!valid) write("warn", "Invalid LOG_LEVEL; using info", "Logger")
    return {
        setToken(token: string) { secret = token },
        debug: (message: string, scope: string, error?: unknown) => write("debug", message, scope, error),
        info: (message: string, scope: string) => write("info", message, scope),
        warn: (message: string, scope: string, error?: unknown) => write("warn", message, scope, error),
        error: (message: string, scope: string, error?: unknown) => write("error", message, scope, error),
        fatal: (message: string, scope: string, error?: unknown) => write("fatal", message, scope, error),
    }
}

export default createLogger()
