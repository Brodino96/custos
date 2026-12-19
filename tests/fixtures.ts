import template from "../config.example.json"

// Runtime modules receive a resolved token, unlike the public JSON template.
export const example = { ...template, bot: { ...template.bot, token: "test-only" } }
