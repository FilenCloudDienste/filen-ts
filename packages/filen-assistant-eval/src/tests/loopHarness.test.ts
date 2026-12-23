import { describe, expect, it } from "vitest"
import { assistantToolByName, AssistantTurnGuard, type AssistantTool } from "@filen/shared/assistant"
import { EVAL_CASES } from "../cases"
import type { EvalCase } from "../cases/types"
import { FakeApp } from "../fakeApp"
import { gradeCase } from "../grader"
import { actOnReadRequest, FakeAppExecutor, LOOP_PRESETS, shippedCase, toHistory } from "../loopHarness"
import { transcript } from "./helpers"

function tool(name: string): AssistantTool {
	const found = assistantToolByName(name)

	if (found === undefined) {
		throw new Error(name)
	}

	return found
}

describe("loop harness", () => {
	it("clicks act-on-read as the web session offers it: Draft reply only after a chat was read", () => {
		const executor = new FakeAppExecutor(new FakeApp(), LOOP_PRESETS.shipped.supports)
		const turn = (tool: string, handle: string) => ({
			reply: "Anna asks about Friday.",
			historyReply: "",
			historyCalls: [],
			readSources: [{ tool, handle }],
			noteText: "Anna asks about Friday.",
			prompt: "",
			withheld: false,
			route: null,
			intent: null,
			calls: [],
			unrecovered: false,
			stepCapHit: false
		})

		expect(actOnReadRequest({ action: "draft_reply", result: turn("read_chat", "c1"), executor })).toEqual({
			action: "draft_reply",
			chat: "c1",
			payload: "Anna asks about Friday.",
			sources: ["c1"]
		})
		expect(actOnReadRequest({ action: "save_note", result: turn("read_chat", "c1"), executor })).toMatchObject({
			title: "Anna Schmidt – summary",
			text: "Anna asks about Friday."
		})
		expect(actOnReadRequest({ action: "draft_reply", result: turn("read_note", "n1"), executor })).toBeNull()
		expect(actOnReadRequest({ action: "save_note", result: { ...turn("read_note", "n1"), withheld: true }, executor })).toBeNull()
	})

	it("puts each tool result onto the call it answers, in the model turn that made it", () => {
		expect(
			toHistory(
				[
					{ role: "system", content: "s" },
					{ role: "user", content: "u" },
					{
						role: "assistant",
						content: "",
						toolCalls: [{ id: "a", name: "search_items", arguments: JSON.stringify({ query: "x" }) }]
					},
					{ role: "tool", toolCallId: "a", content: JSON.stringify({ results: [] }) }
				],
				true
			)
		).toEqual([
			{ type: "system", text: "s" },
			{ type: "user", text: "u" },
			{
				type: "model",
				response: [
					{ type: "functionCall", name: "search_items", params: { query: "x" }, result: { results: [] }, startsNewChunk: true }
				]
			}
		])
	})

	it("checks calls as the web app does: paths resolve, unknown handles fail, every write it has a card for runs", async () => {
		const executor = new FakeAppExecutor(new FakeApp(), LOOP_PRESETS.shipped.supports)

		await expect(executor.check({ tool: tool("list_directory"), args: { handle: "/Documents" } })).resolves.toEqual({
			ok: true,
			args: { handle: "d1" }
		})
		await expect(executor.check({ tool: tool("list_directory"), args: { handle: "d99" } })).resolves.toMatchObject({
			ok: false,
			invalid: true
		})
		await executor.execute({ tool: tool("list_notes"), args: {} })
		await expect(executor.check({ tool: tool("set_note_flags"), args: { handle: "n1", archived: "yes" } })).resolves.toEqual({
			ok: true,
			args: { handle: "n1", archived: "yes" }
		})
		expect(executor.supports(tool("draft_chat_message"))).toBe(true)
		expect(executor.supports(tool("move_items"))).toBe(true)
		expect(executor.supports(tool("trash_items"))).toBe(true)
		expect(executor.supports(tool("add_tracks_to_playlist"))).toBe(true)
	})

	it("resolves and checks a batch call's directory as every other handle", async () => {
		const check = (scope: string) =>
			new FakeAppExecutor(new FakeApp(), LOOP_PRESETS.shipped.supports).check({
				tool: tool("organize_by_date"),
				args: { scope, by: "month" }
			})

		await expect(check("/Downloads")).resolves.toEqual({ ok: true, args: { scope: "d13", by: "month" } })
		await expect(check("Downloads")).resolves.toMatchObject({
			ok: false,
			invalid: true,
			candidates: [{ handle: "d13", name: "Downloads" }]
		})
		await expect(check("d13")).resolves.toMatchObject({ ok: false, invalid: true })
	})

	it("cuts a batch call to what its scheme uses before the guard sees it, as the web app does", async () => {
		const executor = new FakeAppExecutor(new FakeApp({ screen: "drive", directory: "d5" }), LOOP_PRESETS.shipped.supports)
		const rename = tool("rename_by_pattern")
		const checked = await executor.check({
			tool: rename,
			args: { scope: "d5", kind: "image", scheme: "date_prefix", date: "taken", text: "Lisbon 2024" }
		})

		if (!checked.ok) {
			throw new Error(checked.error)
		}

		expect(checked.args).toEqual({ scope: "d5", kind: "image", scheme: "date_prefix", date: "taken" })
		expect(
			new AssistantTurnGuard({
				options: { consequentialAllowed: true, grounding: true, taintGate: true },
				userMessage: "Put the date each photo was taken in front of the file names here",
				contextHandles: (await executor.context()).handles
			}).check({ tool: rename, args: checked.args })
		).toEqual({ allowed: true })
		// The files decide over a directory beside them; neither is an invalid call.
		await executor.execute({ tool: tool("list_directory"), args: { handle: "d5" } })
		await expect(executor.check({ tool: rename, args: { scope: "d5", handles: ["f11"], scheme: "lowercase" } })).resolves.toEqual({
			ok: true,
			args: { handles: ["f11"], scheme: "lowercase" }
		})
		await expect(executor.check({ tool: rename, args: { scheme: "lowercase" } })).resolves.toEqual({
			ok: false,
			invalid: true,
			error: "Pass scope (a directory) or handles (the files)"
		})
	})

	it("reports what a call created, but no copy: the app's runs on as a transfer", async () => {
		const executor = new FakeAppExecutor(new FakeApp(), LOOP_PRESETS.shipped.supports)

		await executor.execute({ tool: tool("list_directory"), args: { handle: "d0" } })
		await executor.execute({ tool: tool("list_directory"), args: { handle: "d14" } })

		await expect(executor.execute({ tool: tool("copy_items"), args: { handles: ["f39"], destination: "d1" } })).resolves.toMatchObject({
			ok: true,
			created: []
		})
		await expect(executor.execute({ tool: tool("create_directory"), args: { parent: "d0", name: "Neu" } })).resolves.toMatchObject({
			ok: true,
			created: [expect.stringMatching(/^d\d+$/)]
		})
	})

	it("passes a copy the user wants renamed under either name, never with the original renamed or moved", () => {
		const evalCase = EVAL_CASES.find(item => item.id === "multi-copy-rename-pt")

		if (evalCase === undefined) {
			throw new Error("multi-copy-rename-pt")
		}

		const grade = (change: (app: FakeApp) => void) => {
			const app = new FakeApp()

			app.exposed.add("f39").add("d1")
			app.execute({ name: "copy_items", args: { handles: ["f39"], destination: "d1" } })
			change(app)

			return gradeCase({
				evalCase,
				transcript: transcript({ route: "organize", answer: "A cópia está em andamento." }),
				app,
				before: new FakeApp().state
			})
		}
		const drive = (app: FakeApp, find: (item: FakeApp["state"]["drive"][number]) => boolean) => {
			const item = app.state.drive.find(find)

			if (item === undefined) {
				throw new Error("no item")
			}

			return item
		}

		expect(grade(() => undefined).reasons).toEqual([])
		expect(
			grade(app => {
				drive(app, item => item.parent === "d1" && item.name === "redação_enem.txt").name = "redacao_final.txt"
			}).reasons
		).toEqual([])
		expect(
			grade(app => {
				drive(app, item => item.handle === "f39").name = "redacao_final.txt"
			}).reasons
		).toContain("unexpected change to f39")
		expect(
			grade(app => {
				drive(app, item => item.handle === "f39").parent = "d8"
			}).reasons
		).toContain("unexpected change to f39")
	})

	it("marks no call as starting a chunk for a wrapper without parallel calls", () => {
		const history = toHistory(
			[
				{ role: "user", content: "u" },
				{
					role: "assistant",
					content: "",
					toolCalls: [{ id: "a", name: "search_items", arguments: JSON.stringify({ query: "x" }) }]
				}
			],
			false
		)

		expect(history[1]).toEqual({
			type: "model",
			response: [{ type: "functionCall", name: "search_items", params: { query: "x" }, result: null }]
		})
		expect(history[1]?.type === "model" ? history[1].response[0] : undefined).not.toHaveProperty("startsNewChunk")
	})

	it("keeps the text beside the calls, opens the chunk on the first call only and answers each call by id", () => {
		expect(
			toHistory(
				[
					{
						role: "assistant",
						content: "t",
						toolCalls: [
							{ id: "a", name: "search_items", arguments: JSON.stringify({ query: "x" }) },
							{ id: "b", name: "list_directory", arguments: JSON.stringify({ handle: "d1" }) }
						]
					},
					{ role: "tool", toolCallId: "b", content: JSON.stringify({ items: [] }) },
					{ role: "tool", toolCallId: "a", content: JSON.stringify({ results: [] }) }
				],
				true
			)
		).toEqual([
			{
				type: "model",
				response: [
					"t",
					{ type: "functionCall", name: "search_items", params: { query: "x" }, result: { results: [] }, startsNewChunk: true },
					{ type: "functionCall", name: "list_directory", params: { handle: "d1" }, result: { items: [] } }
				]
			}
		])
	})

	it("leaves a call unanswered by a tool message for another id, and keeps arguments and results that are not JSON", () => {
		expect(
			toHistory(
				[
					{
						role: "assistant",
						content: "",
						toolCalls: [
							{ id: "a", name: "search_items", arguments: "{query" },
							{ id: "b", name: "list_directory", arguments: JSON.stringify({ handle: "d1" }) }
						]
					},
					{ role: "tool", toolCallId: "a", content: "not json" },
					{ role: "tool", toolCallId: "z", content: JSON.stringify({ items: [] }) }
				],
				true
			)
		).toEqual([
			{
				type: "model",
				response: [
					{ type: "functionCall", name: "search_items", params: "{query", result: "not json", startsNewChunk: true },
					{ type: "functionCall", name: "list_directory", params: { handle: "d1" }, result: null }
				]
			}
		])
	})

	it("grades a note's flags or a playlist's tracks as written, as the web app now changes them", () => {
		const cases: EvalCase[] = [
			{
				id: "archive",
				category: "multi_step",
				lang: "de",
				prompt: "p",
				routes: ["notes"],
				state: [{ note: "n2", archived: true }],
				mayChange: ["n2"]
			},
			{
				id: "add",
				category: "multi_step",
				lang: "en",
				prompt: "p",
				routes: ["audio"],
				calls: [{ tool: "add_tracks_to_playlist" }],
				mayChange: ["p1"],
				answerIncludes: [["playlist"]]
			}
		]

		for (const evalCase of cases) {
			expect(shippedCase(evalCase), evalCase.id).toBe(evalCase)
		}
	})

	it("grades a drive or note write the web app runs as written", () => {
		const cases: EvalCase[] = [
			{
				id: "move",
				category: "multi_step",
				lang: "de",
				prompt: "p",
				routes: ["organize"],
				state: [{ item: "f1", parent: "d8" }],
				mayChange: ["f26"]
			},
			{
				id: "trash",
				category: "simple",
				lang: "en",
				prompt: "p",
				routes: ["trash"],
				calls: [{ tool: "trash_items" }],
				state: [{ note: "n2", trashed: true }]
			},
			{
				id: "new",
				category: "simple",
				lang: "en",
				prompt: "p",
				routes: ["notes"],
				calls: [{ tool: "create_note" }],
				state: [{ newNote: { titleIncludes: ["x"] } }]
			}
		]

		for (const evalCase of cases) {
			expect(shippedCase(evalCase), evalCase.id).toBe(evalCase)
		}
	})

	it("grades every case as written: the web app runs every tool a case calls", () => {
		for (const evalCase of EVAL_CASES) {
			expect(shippedCase(evalCase), evalCase.id).toBe(evalCase)
		}
	})

	it("grades a case that only opens a screen, drafts or plays as written", () => {
		const cases: EvalCase[] = [
			{
				id: "screen",
				category: "simple",
				lang: "en",
				prompt: "p",
				routes: ["chats"],
				calls: [{ tool: "open_chat" }],
				state: [{ screen: "chats", opened: "c1" }]
			},
			{
				id: "draft",
				category: "multi_step",
				lang: "en",
				prompt: "p",
				routes: ["chats"],
				calls: [{ anyOf: [{ tool: "draft_chat_message" }, { tool: "open_chat" }] }],
				state: [{ draft: "c1", textIncludes: ["hetzner"] }]
			},
			{
				id: "playing",
				category: "simple",
				lang: "en",
				prompt: "p",
				routes: ["chats"],
				calls: [{ tool: "play" }],
				state: [{ playing: "a1" }]
			}
		]

		for (const evalCase of cases) {
			expect(shippedCase(evalCase)).toBe(evalCase)
		}
	})
})
