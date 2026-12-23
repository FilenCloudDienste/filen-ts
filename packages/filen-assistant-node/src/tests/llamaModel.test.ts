import type { AssistantChatMessage, AssistantGenerateRequest } from "@filen/shared/assistant"
import {
	ChatMLChatWrapper,
	type ChatHistoryItem,
	type ChatModelFunctions,
	type ChatWrapper,
	type Llama,
	type LlamaContext,
	type LlamaContextSequence
} from "node-llama-cpp"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { LlamaSlotModel, PROMPT_BATCH_TOKENS, qwen35ChatWrapper, slotSequences, toHistory, type GenerateUpdate } from "../llamaModel"

// What needs no model: the loop's messages as node-llama-cpp's history, the Qwen3.5 wrapper, and the requests over a
// stand-in for a hybrid model's sequence and for LlamaChat.

type ParamsChunk = { callIndex: number; functionName: string; paramsChunk: string; done: boolean }

type ChatOptions = { functions?: ChatModelFunctions; onFunctionCallParamsChunk?: (chunk: ParamsChunk) => void }

// How the next replies end, first to last; a plain "ok" once used up.
const chat = vi.hoisted(() => ({
	replies: [] as { chunks?: ParamsChunk[]; functionCalls?: { functionName: string; params: unknown }[]; stopReason?: string }[]
}))

vi.mock("node-llama-cpp", async importOriginal => {
	// LlamaChat as far as the sequence sees it: the rendered prompt, a checkpoint once it is read, the reply, another.
	class LlamaChat {
		readonly sequence: FakeSequence
		private readonly wrapper: ChatWrapper

		constructor({ contextSequence, chatWrapper }: { contextSequence: FakeSequence; chatWrapper: ChatWrapper }) {
			this.sequence = contextSequence
			this.wrapper = chatWrapper
		}

		async generateResponse(history: ChatHistoryItem[], { functions, onFunctionCallParamsChunk }: ChatOptions) {
			const prompt = promptOf(this.wrapper, history, functions)

			this.sequence.adaptStateToTokens(prompt.slice(0, -1))
			this.sequence.evaluate(prompt.slice(this.sequence.nextTokenIndex))
			this.sequence.takeCheckpoint()
			this.sequence.evaluate(tokenize("ok"))
			this.sequence.takeCheckpoint()

			const { chunks = [], functionCalls, stopReason = "eogToken" } = chat.replies.shift() ?? {}

			for (const chunk of chunks) {
				onFunctionCallParamsChunk?.(chunk)
			}

			return Promise.resolve({ response: "", functionCalls, metadata: { stopReason } })
		}

		dispose(): void {}
	}

	return { ...(await importOriginal<typeof import("node-llama-cpp")>()), LlamaChat }
})

// A token a character.
function tokenize(text: string): number[] {
	return Array.from(text, char => char.codePointAt(0) ?? 0)
}

const MODEL = {
	tokenizer: Object.assign(tokenize, { detokenize: () => "", isSpecialToken: () => false, isEogToken: () => false }),
	fileInfo: { metadata: { general: { architecture: "qwen35" } } }
}

function promptOf(wrapper: ChatWrapper, history: ChatHistoryItem[], functions?: ChatModelFunctions): number[] {
	return wrapper
		.generateContextState({
			chatHistory: history.at(-1)?.type === "model" ? history : [...history, { type: "model", response: [] }],
			...(functions === undefined ? {} : { availableFunctions: functions })
		})
		.contextText.tokenize(MODEL.tokenizer as unknown as LlamaContextSequence["model"]["tokenizer"])
}

// A sequence of a hybrid model: it goes back only to a checkpoint, else it starts over.
class FakeSequence {
	readonly model = MODEL
	readonly contextSize = 100_000
	readonly evaluated: number[] = []
	readonly pieces: number[] = []
	needsCheckpoints = true
	onPiece: (() => void) | undefined
	private tokens: number[] = []
	private checkpoints: number[] = []
	private readonly max: number

	constructor(max: number) {
		this.max = max
	}

	get nextTokenIndex(): number {
		return this.tokens.length
	}

	get lastCheckpointIndex(): number {
		return Math.max(0, (this.checkpoints.at(-1) ?? 0) - 1)
	}

	adaptStateToTokens(tokens: readonly number[]): void {
		const different = this.tokens.findIndex((token, index) => token !== tokens[index])

		if (different === -1) {
			return
		}

		this.checkpoints = this.checkpoints.filter(length => length <= different)
		this.tokens = this.tokens.slice(0, this.needsCheckpoints ? (this.checkpoints.at(-1) ?? 0) : different)
	}

	evaluate(tokens: readonly number[]): void {
		this.tokens.push(...tokens)
		this.evaluated.push(tokens.length)
	}

	evaluateWithoutGeneratingNewTokens(tokens: readonly number[]): Promise<void> {
		this.evaluate(tokens)
		this.pieces.push(tokens.length)
		this.onPiece?.()

		return Promise.resolve()
	}

	takeCheckpoint(): void {
		if (this.needsCheckpoints && this.tokens.length > 0 && this.checkpoints.at(-1) !== this.tokens.length) {
			this.checkpoints = [...this.checkpoints, this.tokens.length].slice(-this.max)
		}
	}

	// The tokens read since the last call.
	read(): number {
		return this.evaluated.splice(0).reduce((sum, count) => sum + count, 0)
	}
}

function slotModel(wrapper?: ChatWrapper) {
	const sequences = slotSequences({
		getSequence: ({ checkpoints }: { checkpoints: { max: number } }) => new FakeSequence(checkpoints.max)
	} as unknown as LlamaContext)
	const model = new LlamaSlotModel({ llama: {} as Llama, sequences, ...(wrapper === undefined ? {} : { wrapper }) })
	const updates: GenerateUpdate[] = []

	return {
		router: sequences.router as unknown as FakeSequence,
		main: sequences.main as unknown as FakeSequence,
		extraction: sequences.extraction as unknown as FakeSequence,
		updates,
		generate: (request: Omit<AssistantGenerateRequest, "maxTokens">, signal: AbortSignal = new AbortController().signal) =>
			model.generate({ maxTokens: 8, ...request }, { signal, onUpdate: update => updates.push(update) })
	}
}

const SYSTEM: AssistantChatMessage = { role: "system", content: "Rule. ".repeat(400) }
const TOOLS: NonNullable<AssistantGenerateRequest["tools"]> = [
	{
		name: "list_directory",
		description: "Lists a directory",
		parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false }
	}
]

beforeEach(() => {
	chat.replies = []
})

function user(content: string): AssistantChatMessage {
	return { role: "user", content }
}

// A step that called a tool, and what it returned.
function step(id: string): AssistantChatMessage[] {
	return [
		{ role: "assistant", content: "", toolCalls: [{ id, name: "list_directory", arguments: JSON.stringify({ path: `/${id}` }) }] },
		{ role: "tool", toolCallId: id, content: JSON.stringify({ items: [id] }) }
	]
}

describe("toHistory", () => {
	it("puts each tool result onto the call it answers, inside the model turn that made it", () => {
		expect(
			toHistory(
				[
					{ role: "system", content: "s" },
					{ role: "user", content: "list" },
					{
						role: "assistant",
						content: "",
						toolCalls: [
							{ id: "a", name: "list_directory", arguments: JSON.stringify({ path: "/" }) },
							{ id: "b", name: "get_context", arguments: "not json" }
						]
					},
					{ role: "tool", toolCallId: "b", content: "plain" },
					{ role: "tool", toolCallId: "a", content: JSON.stringify({ items: [] }) },
					{ role: "tool", toolCallId: "unknown", content: "dropped" }
				],
				true
			)
		).toEqual([
			{ type: "system", text: "s" },
			{ type: "user", text: "list" },
			{
				type: "model",
				response: [
					{ type: "functionCall", name: "list_directory", params: { path: "/" }, result: { items: [] }, startsNewChunk: true },
					{ type: "functionCall", name: "get_context", params: "not json", result: "plain" }
				]
			}
		])
	})

	it("keeps a reply's text and marks no chunk for a template without parallel calls", () => {
		expect(toHistory([{ role: "assistant", content: "Done.", toolCalls: [{ id: "a", name: "x", arguments: "{}" }] }], false)).toEqual([
			{ type: "model", response: ["Done.", { type: "functionCall", name: "x", params: {}, result: null }] }
		])
	})
})

describe("qwen35ChatWrapper", () => {
	it("discourages thinking, and opens calls with Qwen's own call token", () => {
		const wrapper = qwen35ChatWrapper()

		expect(wrapper.wrapperName).toBe("Qwen")
		expect(JSON.stringify(wrapper.settings.functions.call.prefix)).toContain("<tool_call>")
	})
})

describe("LlamaSlotModel: a hybrid model's cached prompt", () => {
	it("reads only its own message after a system prompt the router has read", async () => {
		const { generate, router } = slotModel()

		await generate({ slot: "router", messages: [SYSTEM, user("Hi")] })
		expect(router.read()).toBeGreaterThan(SYSTEM.content.length)

		for (const message of ["Hide the sidebar", "Pause the music", "Pause it"]) {
			await generate({ slot: "router", messages: [SYSTEM, user(message)] })
			expect(router.read()).toBeLessThan(120)
		}
	})

	it("reads only what a tool step added, and the next turn from where this one began", async () => {
		const { generate, main } = slotModel()
		const question = [SYSTEM, user("What is in there?")]
		const steps: AssistantChatMessage[] = []

		await generate({ slot: "main", tools: TOOLS, messages: question })
		main.read()

		// The most a turn generates: five steps and a closing reply.
		for (const id of ["a", "b", "c", "d", "e"]) {
			steps.push(...step(id))
			await generate({ slot: "main", tools: TOOLS, messages: [...question, ...steps] })
			expect(main.read()).toBeLessThan(400)
		}

		await generate({ slot: "main", tools: TOOLS, messages: [...question, { role: "assistant", content: "Done." }, user("And now?")] })
		expect(main.read()).toBeLessThan(200)
	})

	it("reads the prompt again when its tools changed", async () => {
		const { generate, main } = slotModel()

		await generate({ slot: "main", tools: TOOLS, messages: [SYSTEM, user("Hi")] })
		main.read()
		await generate({ slot: "main", messages: [SYSTEM, user("Hi")] })
		expect(main.read()).toBeGreaterThan(SYSTEM.content.length)
	})

	it("leaves the reply's own tokens to LlamaChat with a template that opens it without a thought", async () => {
		const { generate, main } = slotModel(new ChatMLChatWrapper())

		await generate({ slot: "main", messages: [SYSTEM, user("Hi")] })
		main.read()
		await generate({ slot: "main", messages: [SYSTEM, user("Hi"), { role: "assistant", content: "Hello." }, user("Bye")] })
		expect(main.read()).toBeLessThan(120)
	})

	it("stops between two batches of the prompt", async () => {
		const { generate, router } = slotModel()
		const controller = new AbortController()

		router.onPiece = () => {
			controller.abort()
		}

		await expect(generate({ slot: "router", messages: [SYSTEM, user("Hi")] }, controller.signal)).rejects.toMatchObject({
			name: "AbortError"
		})
		expect(router.pieces).toEqual([PROMPT_BATCH_TOKENS])

		// What it had read counts for the next one.
		router.onPiece = undefined
		router.read()
		await generate({ slot: "router", messages: [SYSTEM, user("Hi")] })
		expect(router.read()).toBeLessThan(SYSTEM.content.length)
		await generate({ slot: "router", messages: [SYSTEM, user("Bye")] })
		expect(router.read()).toBeLessThan(120)
	})

	it.each(["router", "extraction"] as const)("stops between two batches of a long message in the %s slot", async slot => {
		const { generate, [slot]: sequence } = slotModel()
		const controller = new AbortController()
		const long = user("x".repeat(PROMPT_BATCH_TOKENS * 3))

		await generate({ slot, messages: [SYSTEM, user("Hi")] })
		sequence.read()
		sequence.onPiece = () => {
			controller.abort()
		}

		await expect(generate({ slot, messages: [SYSTEM, long] }, controller.signal)).rejects.toMatchObject({ name: "AbortError" })
		expect(sequence.read()).toBe(PROMPT_BATCH_TOKENS)

		// Read in batches to the reply, and once; the next message still starts after the system prompt.
		sequence.onPiece = undefined
		await generate({ slot, messages: [SYSTEM, long] })
		expect(Math.max(...sequence.evaluated)).toBe(PROMPT_BATCH_TOKENS)
		expect(sequence.read()).toBeLessThan(long.content.length)
		await generate({ slot, messages: [SYSTEM, user("Bye")] })
		expect(sequence.read()).toBeLessThan(120)
	})

	it("leaves a model that resumes anywhere, and a prompt LlamaChat has to shorten, to LlamaChat", async () => {
		const anywhere = slotModel()

		anywhere.main.needsCheckpoints = false
		await anywhere.generate({ slot: "main", messages: [SYSTEM, user("Hi")] })
		expect(anywhere.main.pieces).toEqual([])

		const long = slotModel()

		await long.generate({ slot: "main", messages: [SYSTEM, user("x".repeat(long.main.contextSize))] })
		expect(long.main.pieces).toEqual([])
	})
})

describe("LlamaSlotModel: a call cut off at the token limit", () => {
	const messages = [user("Note it down")]
	const whole = JSON.stringify({ title: "Trip", content: "Pack the bags" })
	const partial = whole.slice(0, -10)

	function chunk(callIndex: number, paramsChunk: string): ParamsChunk {
		return { callIndex, functionName: "create_note", paramsChunk, done: false }
	}

	it("hands it over with the arguments written so far, after the finished ones", async () => {
		const { generate, updates } = slotModel()

		chat.replies = [
			{ chunks: [chunk(0, partial.slice(0, 8)), chunk(0, partial.slice(8))], functionCalls: [], stopReason: "maxTokens" },
			{
				chunks: [chunk(0, whole), chunk(1, partial)],
				functionCalls: [{ functionName: "create_note", params: JSON.parse(whole) as unknown }],
				stopReason: "maxTokens"
			}
		]

		expect(await generate({ slot: "main", tools: TOOLS, messages })).toEqual({
			content: "",
			toolCalls: [{ id: "nl_1_0", name: "create_note", arguments: partial }],
			truncated: true
		})
		expect(updates).toEqual([{ type: "call", index: 0, name: "create_note" }])
		expect((await generate({ slot: "main", tools: TOOLS, messages })).toolCalls).toEqual([
			{ id: "nl_2_0", name: "create_note", arguments: whole },
			{ id: "nl_2_1", name: "create_note", arguments: partial }
		])
	})

	it("never hands over one without a written argument as a call without arguments", async () => {
		const { generate } = slotModel()

		chat.replies = [{ chunks: [chunk(0, "")], functionCalls: [], stopReason: "maxTokens" }]

		const { toolCalls } = await generate({ slot: "main", tools: TOOLS, messages })

		expect(toolCalls).toHaveLength(1)
		expect(() => JSON.parse(toolCalls[0]?.arguments || "{}") as unknown).toThrow()
	})

	it("leaves it out where no call may be made, and where the reply ended by itself", async () => {
		const { generate } = slotModel()

		chat.replies = [
			{ chunks: [chunk(0, partial)], functionCalls: [], stopReason: "maxTokens" },
			{
				chunks: [chunk(0, whole)],
				functionCalls: [{ functionName: "create_note", params: JSON.parse(whole) as unknown }]
			}
		]

		expect((await generate({ slot: "main", tools: TOOLS, toolChoice: "none", messages })).toolCalls).toEqual([])
		expect((await generate({ slot: "main", tools: TOOLS, messages })).toolCalls).toHaveLength(1)
	})
})
