import { expect, test } from "bun:test"
import { parseModerationDuration } from "../src/utils/duration"

test("moderation durations return rounded milliseconds with explicit units", () => {
    for (const [input, ms] of [
        ["0.001s", 1], ["1.2346s", 1235], ["15m", 900_000], [" 1.5H ", 5_400_000],
        ["30d", 2_592_000_000], ["2w", 1_209_600_000],
    ] as const) expect(parseModerationDuration(input)).toBe(ms)
})

test("only explicit permanent or infinite means no expiry", () => {
    for (const input of ["permanent", " INFINITE\n", " PerManent ", "infinite"]) {
        expect(parseModerationDuration(input)).toBeNull()
    }
    for (const input of ["", "  ", "forever", "infinity", "perm", "1", "0s", "0.0009s", "-1d", "+1s",
        "1h30m", "1 d", "1ms", "1y", "1e3s", ".5h", "NaN", "9".repeat(400) + "w"]) {
        expect(() => parseModerationDuration(input)).toThrow("duration")
    }
})

test("the expiry bound accounts for the current time, not just the duration", () => {
    const remaining = Math.floor((Date.UTC(10000, 0, 1) - Date.now()) / 1000)
    expect(parseModerationDuration(`${remaining - 60}s`)).toBe((remaining - 60) * 1000)
    expect(() => parseModerationDuration(`${remaining + 1}s`)).toThrow("duration")
})
