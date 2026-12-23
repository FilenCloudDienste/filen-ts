import { describe, expect, it } from "vitest"
import { type } from "arktype"
import {
	ASSISTANT_ROUTES,
	ASSISTANT_TOOL_GROUPS,
	ASSISTANT_TOOLS,
	assistantRouteDescription,
	createDirectory,
	defineTool,
	noteFlagChange,
	openRoute,
	parseToolInput,
	portableSchemaViolations,
	readChat,
	renameByPattern,
	isConsequentialTool,
	setNoteFlags,
	toolInputJsonSchema
} from "@filen/shared/assistant"

describe("assistant tool schemas", () => {
	it.each(ASSISTANT_TOOLS.map(tool => [tool.name, tool] as const))("%s compiles to the portable subset", (_name, tool) => {
		const schema = toolInputJsonSchema(tool)

		expect(portableSchemaViolations(schema)).toEqual([])

		for (const [property, definition] of Object.entries(schema.properties)) {
			expect(
				definition.description ?? (definition.type === "string" && "enum" in definition),
				`${tool.name}.${property}`
			).toBeTruthy()
		}
	})

	it("emits an integer without bounds", () => {
		expect(toolInputJsonSchema(readChat).properties["limit"]).toEqual({
			type: "integer",
			description: "How many recent messages, default 20"
		})
	})

	it("keeps the declared order of arguments and enum values", () => {
		const schema = toolInputJsonSchema(createDirectory)

		expect(Object.keys(schema.properties)).toEqual(["parent", "name"])
		expect(schema.required).toEqual(["parent", "name"])

		const route = toolInputJsonSchema(openRoute).properties["route"]

		expect(route !== undefined && "enum" in route ? route.enum.slice(0, 3) : null).toEqual(["drive", "recents", "favorites"])
	})

	it.each([
		["a nested object", type({ a: "string" })],
		["a union", type("string | boolean")],
		["a number bound", type("number.integer >= 1")],
		["a string format", type("string.email")],
		["a pattern", type(/^f\d+$/)],
		["a float", type.number],
		["a single literal", type.unit("x")]
	])("rejects %s", (_label, argType) => {
		expect(() =>
			toolInputJsonSchema(
				defineTool({
					name: "probe",
					title: "Probe",
					description: "Probe",
					group: "files",
					effect: "read",
					untrustedOutput: "none",
					exfiltrates: false,
					grounded: {},
					input: {
						a: {
							type: argType,
							description: "a"
						}
					}
				})
			)
		).toThrow(/not portable/)
	})
})

describe("assistant tool input parsing", () => {
	it("accepts declared arguments and leaves out the optional ones", () => {
		expect(parseToolInput(createDirectory, { parent: "d1", name: "Invoices" })).toEqual({
			ok: true,
			args: { parent: "d1", name: "Invoices" }
		})
		expect(parseToolInput(readChat, { handle: "c1" })).toEqual({
			ok: true,
			args: { handle: "c1" }
		})
	})

	it("leaves out optional arguments written without a value, as a grammar that requires every property makes them", () => {
		expect(
			parseToolInput(renameByPattern, { scope: "d5", handles: ["d5"], kind: "image", scheme: "date_prefix", text: "", find: " " })
		).toEqual({ ok: true, args: { scope: "d5", kind: "image", scheme: "date_prefix" } })
		expect(parseToolInput(renameByPattern, { scope: "d5", handles: [], scheme: "number", text: "Lisbon" })).toEqual({
			ok: true,
			args: { scope: "d5", scheme: "number", text: "Lisbon" }
		})
		// Files beside the directory are a choice, not a repeat.
		expect(parseToolInput(renameByPattern, { scope: "d5", handles: ["f11"], scheme: "lowercase" })).toEqual({
			ok: true,
			args: { scope: "d5", handles: ["f11"], scheme: "lowercase" }
		})
		// A handle of another kind than the argument takes is a filled-in blank.
		expect(parseToolInput(openRoute, { route: "settings_security", help: "d1", pair: "null" })).toEqual({
			ok: true,
			args: { route: "settings_security" }
		})
		expect(parseToolInput(openRoute, { route: "sync", help: "", pair: "s2" })).toEqual({
			ok: true,
			args: { route: "sync", pair: "s2" }
		})
		// Blank text is no value for a scheme that adds text.
		expect(parseToolInput(renameByPattern, { scope: "d5", scheme: "add_prefix", text: " " })).toEqual({
			ok: true,
			args: { scope: "d5", scheme: "add_prefix" }
		})
		// A required argument stays, whatever it holds: the check refuses it.
		expect(parseToolInput(readChat, { handle: "" })).toEqual({ ok: true, args: { handle: "" } })
	})

	it("keeps a space replace_text finds or writes, but not an empty text", () => {
		expect(parseToolInput(renameByPattern, { scope: "d1", scheme: "replace_text", find: "_", text: " " })).toEqual({
			ok: true,
			args: { scope: "d1", scheme: "replace_text", find: "_", text: " " }
		})
		expect(parseToolInput(renameByPattern, { scope: "d1", scheme: "replace_text", find: " ", text: "" })).toEqual({
			ok: true,
			args: { scope: "d1", scheme: "replace_text", find: " " }
		})
		// Its other arguments blank out as anywhere.
		expect(parseToolInput(renameByPattern, { scope: " ", handles: ["f1"], scheme: "replace_text", find: "a" })).toEqual({
			ok: true,
			args: { handles: ["f1"], scheme: "replace_text", find: "a" }
		})
	})

	it("takes a note flag as unchanged, yes or no, so a grammar that requires every flag still asks for one change", () => {
		const args = { handle: "n1", pinned: "yes", favorite: "unchanged", archived: "no" }

		expect(parseToolInput(setNoteFlags, args)).toEqual({ ok: true, args })
		expect(parseToolInput(setNoteFlags, { handle: "n1", pinned: true })).toMatchObject({ ok: false })
		expect(toolInputJsonSchema(setNoteFlags).properties["pinned"]).toMatchObject({
			type: "string",
			enum: ["unchanged", "yes", "no"]
		})
		// The model's words, then the checked call's booleans.
		expect(["unchanged", "yes", "no", true, false, undefined].map(noteFlagChange)).toEqual([
			undefined,
			true,
			false,
			true,
			false,
			undefined
		])
	})

	it("names every problem for the model to correct", () => {
		expect(parseToolInput(readChat, { handle: 1, limit: 1.5, extra: true })).toEqual({
			ok: false,
			error: "handle must be a string (was a number); limit must be an integer (was 1.5); extra must be removed"
		})
		expect(parseToolInput(createDirectory, { parent: "d1" })).toEqual({
			ok: false,
			error: "name must be a string (was missing)"
		})
		expect(parseToolInput(openRoute, { route: "nowhere" })).toMatchObject({
			ok: false,
			error: expect.stringMatching(/^route must be .*"drive".* \(was "nowhere"\)$/) as unknown
		})
	})

	it("refuses anything but a plain object", () => {
		for (const input of [null, [], "x", 1]) {
			expect(parseToolInput(createDirectory, input)).toEqual({
				ok: false,
				error: "input must be an object"
			})
		}
	})
})

describe("assistant tool registry", () => {
	it("has unique snake_case names", () => {
		const names = ASSISTANT_TOOLS.map(tool => tool.name)

		expect(new Set(names).size).toBe(names.length)

		for (const name of names) {
			expect(name).toMatch(/^[a-z][a-z_]*[a-z]$/)
		}
	})

	it("offers at most six tools per group and every tool in its home group", () => {
		for (const [group, definition] of Object.entries(ASSISTANT_TOOL_GROUPS)) {
			expect(definition.tools.length, group).toBeLessThanOrEqual(6)
		}

		for (const tool of ASSISTANT_TOOLS) {
			expect(ASSISTANT_TOOL_GROUPS[tool.group].tools, tool.name).toContain(tool)
		}
	})

	it("offers a tool under its registry name with the same metadata and at most its arguments", () => {
		for (const [group, definition] of Object.entries(ASSISTANT_TOOL_GROUPS)) {
			for (const offered of definition.tools) {
				const registered = ASSISTANT_TOOLS.find(tool => tool.name === offered.name)
				const properties = Object.keys(toolInputJsonSchema(offered).properties)

				expect(registered, `${group}: ${offered.name}`).toBeDefined()
				expect(portableSchemaViolations(toolInputJsonSchema(offered))).toEqual([])
				expect(Object.keys(toolInputJsonSchema(registered ?? offered).properties)).toEqual(expect.arrayContaining(properties))
				expect([offered.effect, offered.untrustedOutput, offered.exfiltrates, offered.grounded]).toEqual([
					registered?.effect,
					registered?.untrustedOutput,
					registered?.exfiltrates,
					registered?.grounded
				])

				// Small models fill every optional argument, so drive filters come only with the insights route. Notes
				// carry one date and their list is cut at a fixed length, so list_notes filters before the cut wherever
				// it is offered.
				if (group !== "insights" && offered.name !== "list_notes") {
					expect(properties, `${group}: ${offered.name}`).not.toContain("period")
				}

				if (group !== "insights" && offered.name === "list_directory") {
					expect(properties, `${group}: ${offered.name}`).not.toContain("kind")
				}
			}
		}
	})

	it("describes every route", () => {
		for (const route of ASSISTANT_ROUTES) {
			expect(assistantRouteDescription(route).length).toBeGreaterThan(0)
		}
	})

	it("offers no irreversible deletion", () => {
		for (const tool of ASSISTANT_TOOLS) {
			expect(tool.name).not.toMatch(/delete|empty|purge|unshare|leave|account/)
		}

		// The only way to delete is the restorable trash; a new modifying tool has to be added here on purpose.
		expect(
			ASSISTANT_TOOLS.filter(tool => tool.effect === "modifying")
				.map(tool => tool.name)
				.sort()
		).toEqual([
			"move_items",
			"organize_by_date",
			"rename_by_pattern",
			"rename_item",
			"restore_items",
			"set_favorite",
			"set_note_flags",
			"trash_items"
		])
		expect(ASSISTANT_TOOL_GROUPS.trash.tools.filter(isConsequentialTool).map(tool => tool.name)).toEqual(["trash_items"])
	})

	// Pinned by name: deriving the expectation from effect/exfiltrates would restate isConsequentialTool
	// and pass for any registry, e.g. one where draft_chat_message lost its exfiltrates flag.
	it("treats exactly the data-changing and outbound tools as consequential", () => {
		expect(
			ASSISTANT_TOOLS.filter(isConsequentialTool)
				.map(tool => tool.name)
				.sort()
		).toEqual([
			"add_tracks_to_playlist",
			"copy_items",
			"create_directory",
			"create_note",
			"draft_chat_message",
			"move_items",
			"organize_by_date",
			"rename_by_pattern",
			"rename_item",
			"restore_items",
			"set_favorite",
			"set_note_flags",
			"trash_items"
		])
		expect(ASSISTANT_TOOLS.filter(tool => tool.exfiltrates).map(tool => tool.name)).toEqual(["draft_chat_message"])
	})

	it("grounds only declared arguments and every handle of a consequential tool", () => {
		for (const tool of ASSISTANT_TOOLS) {
			const properties = Object.keys(toolInputJsonSchema(tool).properties)
			const grounded = [...(tool.grounded.handles ?? []), ...(tool.grounded.text ?? [])]

			for (const key of grounded) {
				expect(properties, `${tool.name}.${key}`).toContain(key)
			}

			if (isConsequentialTool(tool)) {
				const handleArgs = properties.filter(
					key =>
						key === "handle" ||
						key === "handles" ||
						key === "parent" ||
						key === "destination" ||
						key === "chat" ||
						key === "playlist"
				)

				expect(tool.grounded.handles ?? [], tool.name).toEqual(expect.arrayContaining(handleArgs))
			}
		}
	})

	it("marks every tool that returns other people's text as untrusted", () => {
		const content = ASSISTANT_TOOLS.filter(tool => tool.untrustedOutput === "content").map(tool => tool.name)

		expect(content.sort()).toEqual(["read_chat", "read_document", "read_note", "read_text_file"])

		for (const tool of ASSISTANT_TOOLS) {
			// audio_control names the track now playing, which may be someone else's file name; get_storage reads
			// only the account's own counters, app_help only the app's own bundled text.
			expect(tool.untrustedOutput === "none", tool.name).toBe(
				tool.name === "open_route" || tool.name === "get_storage" || tool.name === "app_help"
			)
		}
	})
})
