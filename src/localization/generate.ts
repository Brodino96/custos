import { placeholders, reference } from "./catalog"

// JSON imports widen literals to string. Derive the call signatures from the actual templates.
const lines = ["// Generated from en.json by bun run lang:types. Do not edit.", "export interface ParametersByKey {"]
for (const [key, message] of reference) {
    const names = placeholders(typeof message === "string" ? message : message.other)
    const fields = names.map(name => `${name}: ${name === "count" ? "number" : "string | number"}`)
    lines.push(`    "${key}": ${fields.length ? `[values: { ${fields.join(", ")} }]` : "[]"}`)
}
const content = [...lines, "}", ""].join("\n")
const output = Bun.file(`${import.meta.dir}/parameters.ts`)
if (!await output.exists() || (await output.text()).replaceAll("\r\n", "\n") !== content) await Bun.write(output, content)
