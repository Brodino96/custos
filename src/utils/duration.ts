import { DiagnosticError } from "./logger"

const units = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }

function milliseconds(value: unknown, scale: number, maximum: number): number | undefined {
    const match = typeof value === "string" && /^(\d+(?:\.\d+)?)([smhdw])$/.exec(value)
    const ms = match ? Number(match[1]) * units[match[2] as keyof typeof units]
        : typeof value === "number" ? value * scale : NaN
    if (!Number.isFinite(ms) || ms < 1 || ms > maximum) return undefined
    return Math.round(ms)
}

export function parseConfigDuration(value: unknown, path: string, fallback: number): number {
    if (value === undefined) return fallback
    const polling = path === "checkInterval"
    const scale = polling ? units.h : units.d
    const ms = milliseconds(value, scale, polling ? 2_147_483_647 : 8_640_000_000_000_000)
    if (ms === undefined) {
        throw new DiagnosticError(`config.json: ${path}: expected a positive duration (e.g. 15m, 2h, 30d)${polling ? " up to 2147483647ms" : ""}`)
    }
    return ms / scale
}

// Keep the absolute expiry within a four-digit UTC year for Discord timestamps.
const latestExpiry = Date.UTC(10000, 0, 1) - 1

export function parseModerationDuration(value: string): number | null {
    const input = value.trim().toLowerCase()
    if (input === "permanent" || input === "infinite") return null
    const ms = milliseconds(input, 1, latestExpiry - Date.now())
    if (ms === undefined) throw new Error("Expected a positive duration (e.g. 15m, 2h, 30d) ending before year 10000, permanent or infinite")
    return ms
}
