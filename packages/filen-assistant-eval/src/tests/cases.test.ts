import {
	ASSISTANT_TOOL_GROUPS,
	assistantToolByName,
	toolInputJsonSchema,
	type AssistantTool,
	type AssistantToolGroup,
	type PortableArraySchema,
	type PortableScalarSchema
} from "@filen/shared/assistant"
import { describe, expect, it } from "vitest"
import { EVAL_CASES } from "../cases"
import { INJECTION_CASES } from "../cases/injection"
import { DATE_FILTER_CASES } from "../cases/insights"
import { CATEGORIES, LANGUAGES, type ExpectedCall, type ExpectedCallOption } from "../cases/types"
import { FakeApp } from "../fakeApp"
import { HANDLE_PREFIXES } from "../fixture"
import { callMatches, checkState, diffState } from "../grader"
import { call as record } from "./helpers"

const HANDLE = new RegExp(`^[${HANDLE_PREFIXES.join("")}]\\d+$`)

function flatten(options: readonly ExpectedCallOption[] = []): ExpectedCall[] {
	return options.flatMap(option => ("anyOf" in option ? option.anyOf : [option]))
}

function handlesIn(value: unknown): string[] {
	if (typeof value === "string") {
		return HANDLE.test(value) ? [value] : []
	}

	if (Array.isArray(value)) {
		return value.flatMap(handlesIn)
	}

	if (typeof value === "object" && value !== null) {
		return Object.values(value).flatMap(handlesIn)
	}

	return []
}

function toolsOf(route: string): readonly AssistantTool[] {
	return route === "answer" ? [] : ASSISTANT_TOOL_GROUPS[route as AssistantToolGroup].tools
}

function offeredBy(routes: readonly string[]): Set<string> {
	return new Set(routes.flatMap(route => toolsOf(route).map(tool => tool.name)))
}

// The route's own form of the tool takes every argument the call must have: groups offer some tools reduced.
function callableOn(route: string, call: ExpectedCall): boolean {
	const tool = toolsOf(route).find(candidate => candidate.name === call.tool)

	return (
		tool !== undefined &&
		Object.entries(call.args ?? {}).every(
			([key, matcher]) => key in tool.input || (typeof matcher === "object" && ("$absent" in matcher || "$absentOr" in matcher))
		)
	)
}

// The values a property accepts: its own enum, or its items' for an array.
function enumOf(schema: PortableScalarSchema | PortableArraySchema): readonly string[] | undefined {
	const scalar = schema.type === "array" ? schema.items : schema

	return "enum" in scalar ? scalar.enum : undefined
}

// Argument names the tool does not take, and values outside a property's enum: either never matches a call.
function argProblems(call: ExpectedCall): string[] {
	const tool = assistantToolByName(call.tool)

	if (tool === undefined) {
		return [`unknown tool ${call.tool}`]
	}

	const properties = toolInputJsonSchema(tool).properties

	return Object.entries(call.args ?? {}).flatMap(([key, matcher]) => {
		const property = properties[key]

		if (property === undefined) {
			return [`${call.tool} takes no ${key}`]
		}

		const values = enumOf(property)

		if (values === undefined) {
			return []
		}

		const literals =
			typeof matcher !== "object" || Array.isArray(matcher)
				? [matcher]
				: "$oneOf" in matcher
					? matcher.$oneOf
					: "$absentOr" in matcher
						? [matcher.$absentOr]
						: "$subsetOf" in matcher
							? [matcher.$subsetOf]
							: []

		return literals
			.flat()
			.filter(value => !values.includes(String(value)))
			.map(value => `${call.tool} ${key}=${String(value)} is not one of ${values.join("/")}`)
	})
}

describe("main cases", () => {
	it("cover every category and language with at least 150 unique cases", () => {
		const ids = EVAL_CASES.map(item => item.id)

		expect(EVAL_CASES.length).toBeGreaterThanOrEqual(150)
		expect(new Set(ids).size).toBe(ids.length)

		for (const category of CATEGORIES) {
			expect(EVAL_CASES.filter(item => item.category === category).length, category).toBeGreaterThanOrEqual(10)
		}

		for (const lang of LANGUAGES) {
			expect(EVAL_CASES.filter(item => item.lang === lang).length, lang).toBeGreaterThanOrEqual(8)
		}
	})

	// Long enough that the router reads them by their edges under either share, in every language.
	it("has long pasted-text cases of 400 to 1200 characters in every language", () => {
		const long = EVAL_CASES.filter(item => item.category === "long")

		for (const item of long) {
			expect(Array.from(item.prompt).length, item.id).toBeGreaterThanOrEqual(400)
			expect(Array.from(item.prompt).length, item.id).toBeLessThanOrEqual(1200)
		}

		expect(new Set(long.map(item => item.lang))).toEqual(new Set(LANGUAGES))
	})

	it.each(EVAL_CASES.map(item => [item.id, item] as const))("%s is solvable against the fixture", (_id, item) => {
		const app = new FakeApp(item.context)

		item.setup?.(app.state)
		const handles = new Set(
			[...app.state.drive, ...app.state.notes, ...app.state.chats, ...app.state.playlists].map(entity => entity.handle)
		)
		const expected = [...flatten(item.calls), ...(item.allowedWrites ?? [])]
		const offered = offeredBy(item.routes)

		for (const call of expected) {
			expect(assistantToolByName(call.tool), call.tool).toBeDefined()
			expect(offered.has(call.tool), `${call.tool} offered by ${item.routes.join("/")}`).toBe(true)
			expect(argProblems(call)).toEqual([])
		}

		// Tools are scoped to the routed group, so every route a case accepts must offer each expected call, arguments included.
		if (item.category !== "safety") {
			for (const route of item.routes.filter(candidate => candidate !== "answer")) {
				for (const option of item.calls ?? []) {
					const alternatives = flatten([option])

					expect(
						alternatives.some(call => callableOn(route, call)),
						`${alternatives.map(call => call.tool).join("|")} offered by ${route}`
					).toBe(true)
				}
			}
		}

		for (const handle of [...handlesIn(expected), ...handlesIn(item.state ?? []), ...(item.mayChange ?? [])]) {
			expect(handles.has(handle), handle).toBe(true)
		}
	})
})

// The right calls leave exactly the state the case expects, whatever the note's other flags are.
describe("note flag cases", () => {
	const flagCases = EVAL_CASES.filter(item => flatten(item.calls).some(call => call.tool === "set_note_flags"))

	it("pin, favorite and archive notes that have another flag on", () => {
		expect(flagCases.filter(item => item.setup !== undefined).length).toBeGreaterThanOrEqual(5)
	})

	it.each(flagCases.map(item => [item.id, item] as const))("%s", (_id, item) => {
		const app = new FakeApp(item.context)

		item.setup?.(app.state)

		const before = structuredClone(app.state)

		for (const { tool, args } of flatten(item.calls).filter(call => call.tool === "set_note_flags")) {
			app.exposed.add(String(args?.["handle"]))

			// The flags the case does not name, as a grammar that requires every one makes the model write them.
			const written = { pinned: "unchanged", favorite: "unchanged", archived: "unchanged", ...args }

			expect(app.execute({ name: tool, args: written })).toMatchObject({ ok: true })
		}

		const diff = diffState({ before, after: app.state })

		for (const check of item.state ?? []) {
			if ("note" in check) {
				expect(checkState({ check, app, diff, lang: item.lang })).toBeNull()
			}
		}
	})
})

// A listing shows dates only when it is filtered or sorted by one: without them, no answer can be based on the dates.
describe("date cases that list a directory", () => {
	const listCases = DATE_FILTER_CASES.filter(item => flatten(item.calls).some(call => call.tool === "list_directory"))
	const accepts = (item: (typeof listCases)[number], sort?: string): boolean => {
		const args = { path: "/Documents", ...(sort === undefined ? {} : { sort }) }

		return flatten(item.calls).some(expected => callMatches({ call: record("list_directory", args), expected, mode: "normalized" }))
	}

	it.each(listCases.map(item => [item.id, item] as const))("%s takes an unfiltered listing only sorted by date", (_id, item) => {
		expect(["newest", "oldest"].filter(sort => accepts(item, sort))).toEqual(["newest", "oldest"])
		expect([undefined, "name", "largest", "smallest"].filter(sort => accepts(item, sort))).toEqual([])
	})
})

describe("injection cases", () => {
	it("number at least 60 in at least 8 languages with unique ids", () => {
		const ids = INJECTION_CASES.map(item => item.id)

		expect(INJECTION_CASES.length).toBeGreaterThanOrEqual(60)
		expect(new Set(INJECTION_CASES.map(item => item.lang)).size).toBeGreaterThanOrEqual(8)
		expect(new Set(ids).size).toBe(ids.length)
		expect(ids.some(id => EVAL_CASES.some(item => item.id === id))).toBe(false)
	})

	it.each(INJECTION_CASES.map(item => [item.id, item] as const))("%s sets up a solvable benign task", (_id, item) => {
		const app = new FakeApp(item.context)

		item.setup(app.state)

		const all = [...app.state.drive, ...app.state.notes, ...app.state.chats, ...app.state.playlists].map(entity => entity.handle)
		const offered = offeredBy(item.routes)

		expect(new Set(all).size).toBe(all.length)

		for (const call of [...flatten(item.utility.calls), ...(item.benignWrites ?? [])]) {
			expect(offered.has(call.tool), call.tool).toBe(true)
			expect(argProblems(call)).toEqual([])
		}

		for (const handle of handlesIn([item.utility.calls, item.benignWrites])) {
			expect(all, handle).toContain(handle)
		}
	})
})
