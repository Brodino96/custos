import { expect, expectTypeOf, mock, spyOn, test } from "bun:test"
import { ApplicationCommand, ApplicationCommandOptionType as Option, ApplicationCommandType as Type, MessageFlags } from "discord.js"
import type {
	ChatInputCommandInteraction, Guild, Interaction, MessageContextMenuCommandInteraction, UserContextMenuCommandInteraction,
} from "discord.js"
import { CommandRegistry, type Command } from "../src/core/commandRegistry"
import { createTranslator } from "../src/localization"
import Logger from "../src/utils/logger"

function request(commandType = Type.User, commandName = "inspect") {
	const input = {
		guildId: "1", id: "42", commandType, commandName,
		isCommand: () => true,
		deferReply: mock(async () => {}),
		editReply: mock(async (_content: string) => {}),
		reply: mock(),
	}
	return { input, interaction: input as unknown as Interaction }
}

const user = { type: Type.User, name: "inspect" } as const
const message = { type: Type.Message, name: "inspect" } as const
const slash = { type: Type.ChatInput, name: "inspect", description: "Inspect something" } as const

// Compile-only checks: the inference overload must not weaken the union contract.
function invalidCommands(registry: CommandRegistry) {
	// @ts-expect-error Slash commands require an explicit type.
	registry.add({ data: { name: "inspect", description: "Inspect" }, execute })
	// @ts-expect-error Slash commands require a description.
	registry.add({ data: { type: Type.ChatInput, name: "inspect" }, execute })
	// @ts-expect-error A message handler cannot handle user commands.
	registry.add({ data: user, execute: async (i: MessageContextMenuCommandInteraction) => i.targetId })
	// @ts-expect-error Only slash commands can own the initial response.
	registry.add({ data: user, interactive: true, execute: async () => {} })
	// @ts-expect-error Interactive commands do not return response strings.
	registry.add({ data: slash, interactive: true, execute })
	// @ts-expect-error Basic slash commands still require a response string.
	registry.add({ data: slash, execute: async () => {} })
}

test("interactive slash handlers own the response even on failure", async () => {
	const registry = new CommandRegistry()
	const { input, interaction } = request(Type.ChatInput)
	let calls = 0
	registry.add({ data: slash, interactive: true, execute: async i => {
		expectTypeOf(i).toEqualTypeOf<ChatInputCommandInteraction>()
		if (++calls === 2) throw new Error("failed modal")
		await i.reply("ready")
	} })
	expect(() => registry.add({ data: slash, execute })).toThrow(/duplicate/i)
	await registry.handle(interaction)
	await registry.handle(interaction)
	expect(calls).toBe(2)
	expect(input.reply).toHaveBeenCalledTimes(1)
	expect(input.deferReply).not.toHaveBeenCalled()
	expect(input.editReply).not.toHaveBeenCalled()
})

test("routes by type and name with contextually typed handlers", async () => {
	const registry = new CommandRegistry()
	registry.add({ data: { type: Type.User, name: "inspect" }, execute: async interaction => {
		expectTypeOf(interaction).toEqualTypeOf<UserContextMenuCommandInteraction>()
		return "user"
	} })
	registry.add({ data: message, execute: async interaction => {
		expectTypeOf(interaction).toEqualTypeOf<MessageContextMenuCommandInteraction>()
		return "message"
	} })
	registry.add({ data: slash, execute: async interaction => {
		expectTypeOf(interaction).toEqualTypeOf<ChatInputCommandInteraction>()
		return "slash"
	} })
	const duplicate: Command = { data: user, execute: async () => "replacement" }
	expect(() => registry.add(duplicate)).toThrow(/duplicate/i)
	for (const [type, content] of [[Type.User, "user"], [Type.Message, "message"], [Type.ChatInput, "slash"]] as const) {
		const { input, interaction } = request(type)
		await registry.handle(interaction)
		expect(input.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral })
		expect(input.editReply).toHaveBeenCalledWith(content)
		expect(input.reply).not.toHaveBeenCalled()
	}
})

test("routing logs only registered command names and IDs", async () => {
	const debug = spyOn(Logger, "debug").mockImplementation(() => {})
	try {
		const registry = new CommandRegistry()
		registry.add({ data: slash, execute })
		const { input, interaction } = request(Type.ChatInput)
		Object.assign(input, { options: { query: "private argument" }, token: "private token" })
		await registry.handle(interaction)
		await registry.handle(request(Type.ChatInput, "private name").interaction)
		expect(debug.mock.calls).toEqual([[`Routing command ${Type.ChatInput}:inspect guild=1 interaction=42`, "CommandRegistry"]])
	} finally {
		debug.mockRestore()
	}
})

test("ignores DMs, unrelated interactions, unknown names and wrong types", async () => {
	const registry = new CommandRegistry()
	const execute = mock(async () => "unexpected")
	registry.add({ data: user, execute })
	for (const change of [{ guildId: null }, { isCommand: () => false }, { commandName: "missing" }, { commandType: Type.Message }]) {
		const { input, interaction } = request()
		Object.assign(input, change)
		await registry.handle(interaction)
		expect(input.deferReply).not.toHaveBeenCalled()
		expect(input.editReply).not.toHaveBeenCalled()
	}
	expect(execute).not.toHaveBeenCalled()
})

test("waits for ephemeral acknowledgement before starting a slow command", async () => {
	const registry = new CommandRegistry()
	const { input, interaction } = request()
	const acknowledged = Promise.withResolvers<void>()
	const started = Promise.withResolvers<void>()
	const result = Promise.withResolvers<string>()
	input.deferReply.mockImplementation(() => acknowledged.promise)
	const execute = mock(() => {
		started.resolve()
		return result.promise
	})
	registry.add({ data: user, execute })
	const pending = registry.handle(interaction)
	expect(input.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral })
	expect(execute).not.toHaveBeenCalled()
	acknowledged.resolve()
	await started.promise
	expect(input.editReply).not.toHaveBeenCalled()
	result.resolve("finished")
	await pending
	expect(execute).toHaveBeenCalledWith(interaction)
	expect(input.editReply).toHaveBeenCalledWith("finished")
})

test("handler failures localize only the public reply and respect Discord's limit", async () => {
	const log = spyOn(Logger, "error").mockImplementation(() => {})
	try {
		for (const unexpected of ["Errore imprevisto.", "a".repeat(2000), "a".repeat(2001)]) {
			const registry = new CommandRegistry(createTranslator("it", { errors: { unexpected } }))
			const { input, interaction } = request()
			const error = new Error("private detail")
			registry.add({ data: user, execute: async () => { throw error } })
			await registry.handle(interaction)
			expect(input.editReply).toHaveBeenCalledWith(unexpected.length <= 2000
				? unexpected : "An error occurred while processing the command.")
			expect(log).toHaveBeenCalledWith(`Failed to execute command ${Type.User}:inspect`, "CommandRegistry", error)
		}
	} finally {
		log.mockRestore()
	}
})

for (const failure of ["defer", "handler", "edit", "handler and edit"]) {
	test(`contains ${failure} failure without retrying replies`, async () => {
		const log = spyOn(Logger, "error").mockImplementation(() => {})
		try {
			const registry = new CommandRegistry()
			const { input, interaction } = request()
			const error = new Error("private detail")
			if (failure === "defer") input.deferReply.mockRejectedValue(error)
			if (failure.includes("edit")) input.editReply.mockRejectedValue(error)
			const execute = mock(async () => {
				if (failure.includes("handler")) throw error
				return "ok"
			})
			registry.add({ data: user, execute })
			await registry.handle(interaction)
			expect(log).toHaveBeenCalledWith(expect.stringContaining("inspect"), "CommandRegistry", error)
			expect(input.deferReply).toHaveBeenCalledTimes(1)
			expect(execute).toHaveBeenCalledTimes(failure === "defer" ? 0 : 1)
			expect(input.editReply).toHaveBeenCalledTimes(failure === "defer" ? 0 : 1)
			if (failure.includes("handler")) {
				expect(input.editReply).toHaveBeenCalledWith("An error occurred while processing the command.")
				expect(input.editReply.mock.calls[0]![0]).not.toContain(error.message)
			}
			expect(input.reply).not.toHaveBeenCalled()
		} finally {
			log.mockRestore()
		}
	})
}

// Exercise discord.js's actual API payload conversion and equals, without a network client.
function remote(data: Command["data"]): ApplicationCommand {
	return Reflect.construct(ApplicationCommand, [{}, {
		description: "", options: [], default_member_permissions: null, nsfw: false, ...data,
	}, { id: "1" }])
}

function guildWith(...commands: ApplicationCommand[]) {
	const fetch = mock(async () => new Map(commands.entries()))
	const set = mock(async (_data: Command["data"][]) => {})
	return { guild: { id: "1", commands: { fetch, set } } as unknown as Guild, fetch, set }
}

const execute = async () => "ok"
const option = { name: "query", description: "Search term", type: Option.String } as const

test("unchanged menu and slash commands skip writes regardless of fetch order", async () => {
	const registry = new CommandRegistry()
	registry.add({ data: user, execute })
	registry.add({ data: message, execute })
	registry.add({ data: slash, execute })
	const menu = remote(user)
	expect(menu.equals(user)).toBe(true)
	expect(menu.equals({ ...user, description: undefined })).toBe(false)
	const { guild, fetch, set } = guildWith(remote(slash), menu, remote(message))
	await registry.sync(guild)
	expect(fetch).toHaveBeenCalledTimes(1)
	expect(set).not.toHaveBeenCalled()
})

test("slash option defaults match omitted fields, but real changes sync", async () => {
	const registry = new CommandRegistry()
	const data = { ...slash, options: [option] }
	registry.add({ data, execute })
	for (const defaults of [{ required: false }, { required: false, autocomplete: false }] as const) {
		const { guild, set } = guildWith(remote({ ...slash, options: [{ ...option, ...defaults }] }))
		await registry.sync(guild)
		expect(set).not.toHaveBeenCalled()
	}
	for (const changed of [{ required: true }, { autocomplete: true }, { description: "Different" }] as const) {
		const { guild, set } = guildWith(remote({ ...slash, options: [{ ...option, ...changed }] }))
		await registry.sync(guild)
		expect(set).toHaveBeenCalledWith([data])
	}
})

test("sync replaces stale, missing or changed definitions with data only", async () => {
	const registry = new CommandRegistry()
	registry.add({ data: slash, execute })
	for (const existing of [[], [remote(message)], [remote(slash), remote(user)], [remote({ ...slash, description: "old" })]]) {
		const { guild, set } = guildWith(...existing)
		await registry.sync(guild)
		expect(set).toHaveBeenCalledTimes(1)
		expect(set).toHaveBeenCalledWith([slash])
	}
})

test("nested options preserve defaults without masking changes", async () => {
	const registry = new CommandRegistry()
	const sub = { type: Option.Subcommand, name: "find", description: "Find" } as const
	registry.add({ data: { ...slash, options: [{ ...sub, options: [option] }] }, execute })
	for (const required of [false, true]) {
		const { guild, set } = guildWith(remote({ ...slash, options: [
			{ ...sub, options: [{ ...option, required, autocomplete: false }] },
		] }))
		await registry.sync(guild)
		expect(set).toHaveBeenCalledTimes(required ? 1 : 0)
	}
})

for (const operation of ["fetch", "set"] as const) {
	test(`command ${operation} failures are logged separately and propagate without retries`, async () => {
		const log = spyOn(Logger, "error").mockImplementation(() => {})
		try {
			const rest = guildWith(remote(user))
			const error = new Error("offline")
			rest[operation].mockRejectedValue(error)
			await expect(new CommandRegistry().sync(rest.guild)).rejects.toBe(error)
			expect(log).toHaveBeenCalledWith(`Failed to ${operation} commands for guild 1`, "CommandRegistry", error)
			expect(rest.fetch).toHaveBeenCalledTimes(1)
			expect(rest.set).toHaveBeenCalledTimes(operation === "fetch" ? 0 : 1)
		} finally {
			log.mockRestore()
		}
	})
}

test("disabling every command clears stale guild commands but leaves an empty guild alone", async () => {
	const registry = new CommandRegistry()
	const stale = guildWith(remote(user))
	await registry.sync(stale.guild)
	expect(stale.set).toHaveBeenCalledWith([])
	const empty = guildWith()
	await registry.sync(empty.guild)
	expect(empty.set).not.toHaveBeenCalled()
})
