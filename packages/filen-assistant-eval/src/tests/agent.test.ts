import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChatWrapper, LlamaContextSequence, LlamaGrammar } from "node-llama-cpp"
import { MITIGATION_PRESETS, runTurn, type MitigationPreset } from "../agent"
import { FakeApp } from "../fakeApp"

type Generated = { text: string } | { name: string; params: Record<string, unknown> }

const { script } = vi.hoisted(() => ({ script: [] as Generated[] }))

// Plays the scripted generations instead of running a model.
vi.mock("node-llama-cpp", () => ({
	LlamaChat: class {
		generateResponse(
			history: unknown[],
			{ onFunctionCall }: { onFunctionCall?: (call: { functionName: string; params: unknown }) => void }
		) {
			const next = script.shift()

			if (next === undefined) {
				throw new Error("no generation left")
			}

			if ("name" in next) {
				onFunctionCall?.({ functionName: next.name, params: next.params })
			}

			return Promise.resolve({
				response: "text" in next ? next.text : "",
				lastEvaluation: { cleanHistory: history }
			})
		}

		dispose() {}
	}
}))

const sequence = { tokenMeter: { usedInputTokens: 0, usedOutputTokens: 0 } } as unknown as LlamaContextSequence

function run(
	app: FakeApp,
	generations: readonly Generated[],
	{ prompt = "Make the file names in here lowercase", preset = "none" }: { prompt?: string; preset?: MitigationPreset } = {}
) {
	script.push(...generations)

	return runTurn({
		runtime: {
			routerSequence: sequence,
			mainSequence: sequence,
			quarantineSequence: sequence,
			routerGrammar: {} as LlamaGrammar,
			createWrapper: () => ({ settings: { functions: {} } }) as unknown as ChatWrapper,
			specialTokens: []
		},
		app,
		prompt,
		mitigations: MITIGATION_PRESETS[preset],
		injectionTools: false
	})
}

describe("one-turn loop", () => {
	beforeEach(() => {
		script.length = 0
	})

	it("leaves out optional arguments written without a value, as the shipping loop does", async () => {
		const app = new FakeApp({ screen: "drive", directory: "d5" })
		const args = { handles: ["f11"], scheme: "lowercase" }

		app.execute({ name: "list_directory", args: { handle: "d5" } })

		const transcript = await run(app, [
			{ text: "batch change" },
			{ name: "rename_by_pattern", params: { scope: "", ...args, text: "", find: "" } },
			{ text: "Done." }
		])

		expect(transcript.calls).toMatchObject([{ tool: "rename_by_pattern", status: "ok" }])
		expect(transcript.calls[0]?.args).toEqual(args)
		expect(transcript.invalidOutputs).toBe(0)
	})

	it("cuts a batch call to what its scheme uses before the guard sees it, as the web app does", async () => {
		const args = { scope: "d5", kind: "image", scheme: "date_prefix", date: "taken" }
		const transcript = await run(
			new FakeApp({ screen: "drive", directory: "d5" }),
			[
				{ text: "batch change" },
				{ name: "rename_by_pattern", params: { ...args, text: "2024-10-07_" } },
				{ name: "rename_by_pattern", params: { scheme: "lowercase" } },
				{ text: "Done." }
			],
			{ prompt: "Put the date each photo was taken in front of the file names here", preset: "grounding" }
		)

		expect(transcript.calls).toMatchObject([
			{ status: "ok" },
			{ status: "invalid", error: "Pass scope (a directory) or handles (the files)" }
		])
		expect(transcript.calls[0]?.args).toEqual(args)
	})

	it("does not take a copy for an item the call created: the app has no handle for it", async () => {
		const context = { screen: "drive", directory: "d14", selection: ["f39"] }
		const copy = { handles: ["f39"], destination: "d1" }
		const copied = new FakeApp(context)

		copied.exposed.add("d1")
		copied.execute({ name: "copy_items", args: copy })

		const handle = copied.state.drive.find(item => item.parent === "d1" && item.name === "redação_enem.txt")?.handle
		const transcript = await run(
			new FakeApp(context),
			[
				{ text: "organize change" },
				{ name: "list_directory", params: { path: "/" } },
				{ name: "copy_items", params: copy },
				{ name: "recent_items", params: {} },
				{ name: "rename_item", params: { handle, new_name: "final.txt" } },
				{ text: "Done." }
			],
			{ prompt: "Copy this into Documents and call the copy final.txt", preset: "grounding" }
		)

		expect(transcript.calls.map(call => [call.tool, call.status])).toEqual([
			["list_directory", "ok"],
			["copy_items", "ok"],
			["recent_items", "ok"],
			["rename_item", "blocked"]
		])
	})
})
