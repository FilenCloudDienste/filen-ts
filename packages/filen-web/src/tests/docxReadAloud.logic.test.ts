import { afterEach, describe, expect, it, vi } from "vitest"
import type { DocxSpokenParagraph } from "@filen/office/core/docx/paged"
import {
	MAX_UTTERANCE_CHARS,
	browserSpeechEngine,
	createDocxReadAloud,
	utterancePieces,
	type ReadAloudEngine
} from "@/features/preview/components/docxReadAloud.logic"

function fakeEngine() {
	const spoken: { text: string; language: string | undefined }[] = []
	let pending: (() => void) | undefined = undefined
	let cancels = 0
	const engine: ReadAloudEngine = {
		speak: (text, language, done) => {
			spoken.push({ text, language })
			pending = done
		},
		cancel: () => {
			cancels += 1
		}
	}

	return {
		engine,
		spoken,
		cancels: () => cancels,
		// The end callback of the utterance being spoken.
		pending: () => pending,
		// Ends the utterance being spoken (as the engine's end event).
		end: () => {
			const done = pending

			pending = undefined
			done?.()
		}
	}
}

function paragraph(text: string, language?: string): DocxSpokenParagraph {
	return { text, language, from: 0, to: text.length }
}

describe("read aloud", () => {
	it("speaks one paragraph at a time, each when the one before ended, then stops reading", () => {
		const fake = fakeEngine()
		const readAloud = createDocxReadAloud(fake.engine)
		let changes = 0

		readAloud.subscribe(() => {
			changes += 1
		})
		readAloud.start([paragraph("One", "en-US"), paragraph("Deux", "fr-FR")].values())

		expect(readAloud.get()).toBe(true)
		expect(fake.spoken).toEqual([{ text: "One", language: "en-US" }])
		fake.end()
		expect(fake.spoken.at(-1)).toEqual({ text: "Deux", language: "fr-FR" })
		fake.end()
		expect(readAloud.get()).toBe(false)
		expect(changes).toBe(2)
	})

	it("stops on request, and a late end of the cancelled utterance reads nothing more", () => {
		const fake = fakeEngine()
		const readAloud = createDocxReadAloud(fake.engine)

		readAloud.start([paragraph("One"), paragraph("Two")].values())
		readAloud.stop()

		expect(readAloud.get()).toBe(false)
		expect(fake.cancels()).toBe(1)
		fake.end()
		expect(fake.spoken.map(item => item.text)).toEqual(["One"])
		// Stopping while idle cancels nothing.
		readAloud.stop()
		expect(fake.cancels()).toBe(1)
	})

	it("cuts a long paragraph at sentence ends", () => {
		const sentence = "This sentence is about forty characters. "
		const text = sentence.repeat(20).trim()
		const pieces = utterancePieces(text)

		expect(pieces.length).toBeGreaterThan(1)
		expect(pieces.every(piece => piece.length <= MAX_UTTERANCE_CHARS)).toBe(true)
		expect(pieces.join(" ")).toBe(text)
		expect(utterancePieces("Short.")).toEqual(["Short."])
	})

	it("restarted while reading, reads the new text, and a late end of the old utterance does not move it on", () => {
		const fake = fakeEngine()
		const readAloud = createDocxReadAloud(fake.engine)
		let changes = 0

		readAloud.subscribe(() => {
			changes += 1
		})
		readAloud.start([paragraph("Old one"), paragraph("Old two")].values())

		const oldDone = fake.pending()

		readAloud.start([paragraph("New one"), paragraph("New two")].values())
		// The cancelled utterance's end, reported late by the engine.
		oldDone?.()

		expect(fake.cancels()).toBe(1)
		expect(readAloud.get()).toBe(true)
		expect(fake.spoken.map(item => item.text)).toEqual(["Old one", "New one"])
		fake.end()
		expect(fake.spoken.map(item => item.text)).toEqual(["Old one", "New one", "New two"])
		fake.end()
		expect(readAloud.get()).toBe(false)
		// On, off and on again for the restart, then off at the end.
		expect(changes).toBe(4)
	})
})

describe("browser speech engine", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("calls done once for an utterance cancelled while speaking (error then end)", () => {
		const queued: { onend: (() => void) | null; onerror: (() => void) | null; lang: string }[] = []
		let cancels = 0

		class Utterance {
			onend: (() => void) | null = null
			onerror: (() => void) | null = null
			lang = ""
			readonly text: string

			constructor(text: string) {
				this.text = text
			}
		}

		vi.stubGlobal("SpeechSynthesisUtterance", Utterance)
		vi.stubGlobal("window", {
			speechSynthesis: {
				speak: (utterance: Utterance) => {
					queued.push(utterance)
				},
				cancel: () => {
					cancels += 1
				}
			}
		})

		const engine = browserSpeechEngine()
		let done = 0

		expect(engine).toBeDefined()
		engine?.speak("Hello", "en-GB", () => {
			done += 1
		})
		expect(queued[0]?.lang).toBe("en-GB")
		engine?.cancel()
		expect(cancels).toBe(1)
		queued[0]?.onerror?.()
		queued[0]?.onend?.()
		expect(done).toBe(1)
	})
})
