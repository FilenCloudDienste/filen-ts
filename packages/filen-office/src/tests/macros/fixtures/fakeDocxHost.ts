import { MacroBridgeClient, type MacroBridgeEnd, type MacroBridgeNext } from "../../../core/macros/bridge/client"
import {
	type MacroCall,
	type MacroParagraphPatch,
	type MacroReply,
	type MacroRunInit,
	type MacroRunPatch,
	type MacroSandboxMessage,
	macroReplyBytes
} from "../../../core/macros/bridge/protocol"
import { MACRO_LIBRARY_CLASSES } from "../../../core/macros/lang/classes"
import { compileProject } from "../../../core/macros/lang/compile"
import { createMacroObjectBuiltins } from "../../../core/macros/lang/builtins/objects"
import { type MacroRunResult, MacroVm } from "../../../core/macros/lang/vm"
import { createMacroWordModel, type MacroWordModel, type MacroWordSelection } from "../../../core/macros/model/word"
import { allBuiltins } from "../builtinsHarness"

// A fake Word page for the Word object model's tests: the main story as its text projection (paragraph marks "\r",
// ending with the final one) that answers the docx calls of the bridge protocol (core/macros/bridge/protocol.ts) the
// way the page does, and logs every call. A call outside the story, or an edit of the final paragraph mark, throws:
// the model must never send one.

export interface FakeFormat {
	readonly from: number
	readonly to: number
	readonly run?: MacroRunPatch
	readonly paragraph?: MacroParagraphPatch
}

class Refusal extends Error {}

function isWordChar(char: string): boolean {
	return /[\p{L}\p{N}_]/u.test(char)
}

export class FakeDocxHost {
	text: string
	readonly log: MacroCall[] = []
	readonly formats: FakeFormat[] = []
	readonly statuses: string[] = []
	readonly dialogs: MacroCall[] = []
	// Spans no edit or format may touch (as protection would), in positions of the current text.
	readonly protectedSpans: (readonly [number, number])[] = []
	// When set, every replace also inserts this text after the new text (the page applying an edit differently).
	drift = ""

	constructor(paragraphs: readonly string[] = ["Hello world", "Second paragraph"]) {
		this.text = paragraphs.map(paragraph => `${paragraph}\r`).join("")
	}

	paragraphs(): string[] {
		return this.text.slice(0, -1).split("\r")
	}

	reads(): number {
		return this.log.filter(call => call.op === "docx.read").length
	}

	answer(message: MacroSandboxMessage): { seq: number; bytes: number; reply: MacroReply } {
		if (message.type !== "call") {
			throw new Error("not a call")
		}

		const call = message.call

		this.log.push(call)

		let reply: MacroReply

		try {
			reply = { outcome: "ok", result: this.serve(call) }
		} catch (error) {
			if (!(error instanceof Refusal)) {
				throw error
			}

			reply = { outcome: "refused", reason: error.message }
		}

		return { seq: message.seq, bytes: macroReplyBytes(reply), reply }
	}

	private span(from: number, to: number, edit: boolean): void {
		const length = this.text.length

		if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from > to || to > (edit ? length - 1 : length)) {
			throw new Error(`invalid span ${from}-${to} of ${length}`)
		}
	}

	private guard(from: number, to: number): void {
		for (const [start, end] of this.protectedSpans) {
			if (from < end && to > start) {
				throw new Refusal("This part of the document is protected")
			}
		}
	}

	private serve(call: MacroCall): unknown {
		switch (call.op) {
			case "docx.read": {
				this.span(call.from, call.to, false)

				const starts: number[] = []

				for (let i = call.from; i <= call.to; i++) {
					if (i < this.text.length && (i === 0 || this.text.charCodeAt(i - 1) === 13)) {
						starts.push(i)
					}
				}

				return { text: this.text.slice(call.from, call.to), paragraphs: Uint32Array.from(starts), length: this.text.length }
			}
			case "docx.replace":
				this.span(call.from, call.to, true)
				this.guard(call.from, call.to)
				this.text = this.text.slice(0, call.from) + call.text + this.drift + this.text.slice(call.to)

				return {}
			case "docx.format":
				this.span(call.from, call.to, false)
				this.guard(call.from, call.to)
				this.formats.push({
					from: call.from,
					to: call.to,
					...(call.run === undefined ? {} : { run: call.run }),
					...(call.paragraph === undefined ? {} : { paragraph: call.paragraph })
				})

				return {}
			case "docx.find": {
				this.span(call.from, call.to, false)

				const haystack = call.matchCase ? this.text : this.text.toLowerCase()
				const needle = call.matchCase ? call.text : call.text.toLowerCase()
				const matches: number[] = []
				let at = call.from
				let more = false

				for (;;) {
					const found = haystack.indexOf(needle, at)

					if (found < 0 || found + needle.length > call.to) {
						break
					}

					const end = found + needle.length
					const whole =
						!call.wholeWord ||
						((found === 0 || !isWordChar(this.text.charAt(found - 1))) &&
							(end >= this.text.length || !isWordChar(this.text.charAt(end))))

					if (whole) {
						if (matches.length / 2 === call.limit) {
							more = true
							break
						}

						matches.push(found, end)
						at = end
					} else {
						at = found + 1
					}
				}

				return { matches: Uint32Array.from(matches), more }
			}
			case "dialog.msgbox":
				this.dialogs.push(call)

				return { button: 1 }
			case "status":
				this.statuses.push(call.text)

				return {}
			default:
				throw new Error(`unexpected ${call.op}`)
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Running macros against the fake page

export interface WordRun {
	readonly result: MacroRunResult
	readonly end: MacroBridgeEnd
	// Debug.Print lines.
	readonly lines: string[]
}

export interface WordRunOptions {
	readonly init?: Partial<MacroRunInit>
	readonly selection?: MacroWordSelection
	readonly name?: string
	// The story length the page gives at run start: its real length by default, null for none.
	readonly storyLength?: number | null
}

export interface WordHarness {
	readonly vm: MacroVm
	readonly client: MacroBridgeClient
	readonly model: MacroWordModel
	readonly page: FakeDocxHost
	run(options?: WordRunOptions): WordRun
}

export function wordHarness(
	modules: string | readonly { name: string; source: string; kind?: "standard" | "document" | "class" }[],
	page = new FakeDocxHost()
): WordHarness {
	const client = new MacroBridgeClient()
	const model = createMacroWordModel(client)
	const natives = new Map([...allBuiltins(), ...createMacroObjectBuiltins(MACRO_LIBRARY_CLASSES), ...model.natives])
	const specs = typeof modules === "string" ? [{ name: "Module1", source: modules }] : modules
	const program = compileProject(
		specs.map(m => ({ name: m.name, kind: m.kind ?? "standard", source: m.source, attributes: [] })),
		{ language: "vba", globals: new Set(["err", "doevents", ...natives.keys()]), intrinsics: model.intrinsics }
	)

	for (const module of program.modules) {
		if (module.error !== undefined) {
			throw new Error(`${module.name}: ${module.error.message} at ${module.error.line}:${module.error.col}`)
		}
	}

	const vm = new MacroVm(program, { natives, classes: MACRO_LIBRARY_CLASSES, documentObject: model.documentObject })

	const run = (options: WordRunOptions = {}): WordRun => {
		const name = options.name ?? "Main"
		const index = vm.program.procedures.findIndex(p => p.name.toLowerCase() === name.toLowerCase())

		if (index < 0) {
			throw new Error(`no procedure ${name}`)
		}

		client.beginRun(vm.ledger)
		const storyLength = options.storyLength === undefined ? page.text.length : (options.storyLength ?? undefined)

		model.beginRun({ host: "docx", ...options.init }, options.selection, storyLength)

		let step = vm.start(index)

		for (let guard = 0; guard < 10_000_000; guard++) {
			if (step.kind === "yield") {
				step = vm.step()
			} else if (step.kind === "host") {
				let message = client.send(step.request)

				for (;;) {
					const next = client.receive(page.answer(message))

					if (next.kind === "send") {
						message = next.message
						continue
					}

					if (next.kind !== "resume") {
						throw new Error(`unexpected ${next.kind}`)
					}

					step = vm.resume(next.bytes, next.reply)
					break
				}
			} else {
				let next: MacroBridgeNext = client.endRun(step.result)

				while (next.kind === "send") {
					next = client.receive(page.answer(next.message))
				}

				if (next.kind !== "ended") {
					throw new Error(`unexpected ${next.kind}`)
				}

				const end = next.end

				model.endRun()

				return { result: step.result, end, lines: step.result.output.split("\n").slice(0, -1) }
			}
		}

		throw new Error("the run did not end")
	}

	return { vm, client, model, page, run }
}
