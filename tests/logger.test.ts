import { expect, spyOn, test } from "bun:test"
import { createLogger, DiagnosticError } from "../src/utils/logger"

function capture(run: () => void) {
    const out = spyOn(console, "log").mockImplementation(() => {})
    const err = spyOn(console, "error").mockImplementation(() => {})
    try {
        run()
        return { stdout: out.mock.calls.flat().join("\n"), stderr: err.mock.calls.flat().join("\n") }
    } finally {
        out.mockRestore()
        err.mockRestore()
    }
}

test("default logs use UTC, scope, severity and distinct streams", () => {
    const { stdout, stderr } = capture(() => {
        const log = createLogger("")
        log.debug("noisy", "Scheduler")
        log.info("Ready", "Core")
        log.warn("Unavailable", "Discord")
        log.error("Failed", "Core")
        log.fatal("Stopping", "Database")
    })
    expect(stdout).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z INFO \[Core\] Ready$/)
    expect(stderr).toContain("WARN [Discord] Unavailable")
    expect(stderr).toContain("ERROR [Core] Failed")
    expect(stderr).toContain("FATAL [Database] Stopping")
})

test("level thresholds and invalid setting fallback", () => {
    for (const level of ["debug", "info", "warn", "error", "fatal"]) {
        const { stdout, stderr } = capture(() => {
            const log = createLogger(` ${level.toUpperCase()} `)
            log.debug("tick", "Test")
            log.info("ready", "Test")
            log.warn("warn", "Test")
            log.error("failed", "Test")
            log.fatal("stop", "Test")
        })
        expect(stdout.includes("tick")).toBe(level === "debug")
        expect(stdout.includes("ready")).toBe(["debug", "info"].includes(level))
        expect(stderr.includes("WARN")).toBe(!["error", "fatal"].includes(level))
        expect(stderr.includes("ERROR")).toBe(level !== "fatal")
        expect(stderr).toContain("FATAL")
    }
    const invalid = capture(() => createLogger("not-a-level").info("visible", "Core"))
    expect(invalid.stderr).toContain("Invalid LOG_LEVEL")
    expect(invalid.stdout).toContain("visible")
})

test("Discord errors retain the error code and safe frames, never the HTTP payload or reason", () => {
    const error = Object.assign(new Error("secret-answer"), {
        code: 50013, status: 403, rawError: { message: "secret-reason" },
        requestBody: { json: { token: "secret-token" } }, url: "https://discord.com/api/webhooks/12/secret-url",
        stack: "Error: secret-answer\n    at post (/private/project/panels.ts:33:12)\n    at next (main.js:500:5)",
    })
    for (const level of ["info", "debug"]) {
        const { stderr } = capture(() => createLogger(level).error("sync", "Whitelist", new AggregateError([error], "secret-aggregate")))
        expect(stderr).toContain("code=50013")
        expect(stderr).toContain("Missing permissions")
        expect(stderr).toContain("http=403")
        expect(stderr.includes("panels.ts:33:12")).toBe(level === "debug")
        expect(stderr).not.toMatch(/secret|private|requestBody|rawError|discord\.com/)
    }
})

test("log lines mask credentials and cannot inject terminal sequences or additional lines", () => {
    const { stderr } = capture(() => {
        const logger = createLogger("debug", "private-env")
        logger.warn("private-env\n\x1b[31m /interactions/123/private-interaction/callback", "Core")
        logger.setToken("private-config")
        logger.error("/webhooks/123/private-webhook?x=1", "Roles", new DiagnosticError("private-config"))
        logger.error("Authorization: Bot private-auth", "Test")
        logger.error("{\"token\":\"private-token\"}", "Test")
    })
    expect(stderr).not.toMatch(/private|\x1b/)
    expect(stderr.split("\n")).toHaveLength(4)
    expect(stderr).toContain("[redacted]")
})

test("startup guidance stays readable and malformed error objects cannot break the logger", () => {
    const { stderr } = capture(() => {
        const log = createLogger("debug")
        log.fatal("Startup failed", "Config", new DiagnosticError("Move the bot above this role"))
        log.error("Database", "Core", { code: "SQLITE_BUSY" })
        log.error("Token", "Core", { code: "TokenInvalid" })
        log.error("Failure", "Core", { get code() { throw Error("secret") } })
        log.error("Request", "Core", "secret")
    })
    expect(stderr).toContain("Move the bot above this role")
    expect(stderr).toContain("Database busy")
    expect(stderr).toContain("DISCORD_TOKEN")
    expect(stderr).toContain("unreadable error")
    expect(stderr).not.toContain("secret")
})
