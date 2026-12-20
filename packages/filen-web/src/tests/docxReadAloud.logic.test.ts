import { afterEach, describe, expect, it, vi } from "vitest"
import type { DocxSpokenParagraph } from "@filen/office/core/docx/paged"
import {
	MAX_UTTERANCE_CHARS,
	browserSpeechEngine,
	createDocxReadAloud,
	localVoice,
	utterancePieces,
	VOICES_WAIT_MS,
	type ReadAloudEnd,
	type ReadAloudEngine
} from "@/features/preview/components/docxReadAloud.logic"

function fakeEngine() {
	const spoken: { text: string; language: string | undefined }[] = []
	let pending: ((end: ReadAloudEnd) => void) | undefined = undefined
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
			done?.("ended")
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
		oldDone?.("ended")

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

describe("voices", () => {
	const voice = (lang: string, localService: boolean, isDefault = false) => ({ lang, localService, default: isDefault })
	const GOOGLE_DE = voice("de-DE", false)
	const EN_US = voice("en-US", true, true)
	const DE_AT = voice("de_AT", true)

	it("reads with a voice on the device only: the language's, its primary language's, else the default", () => {
		expect(localVoice([GOOGLE_DE, EN_US], "de-DE")).toBe(EN_US)
		expect(localVoice([GOOGLE_DE, EN_US, DE_AT], "de-DE")).toBe(DE_AT)
		expect(localVoice([GOOGLE_DE, voice("de-DE", true), DE_AT], "de-de")).toEqual(voice("de-DE", true))
		expect(localVoice([EN_US], undefined)).toBe(EN_US)
		expect(localVoice([GOOGLE_DE], "de-DE")).toBeUndefined()
		expect(localVoice([EN_US].slice(1), undefined)).toBeUndefined()
	})

	it("stops reading where the device has no voice, and says so", () => {
		const onNoVoice = vi.fn()
		const engine: ReadAloudEngine = {
			speak: (_text, _language, done) => {
				done("noVoice")
			},
			cancel: vi.fn()
		}
		const readAloud = createDocxReadAloud(engine, onNoVoice)

		readAloud.start([paragraph("One"), paragraph("Two")].values())
		expect(readAloud.get()).toBe(false)
		expect(onNoVoice).toHaveBeenCalledOnce()
	})
})

describe("browser speech engine", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
		vi.useRealTimers()
	})

	interface Utterance {
		onend: (() => void) | null
		onerror: (() => void) | null
		lang: string
		voice: unknown
		readonly text: string
	}

	function stubSpeech(voices: () => { lang: string; localService: boolean; default: boolean }[]) {
		const queued: Utterance[] = []
		const listeners = new Set<() => void>()
		let cancels = 0

		class FakeUtterance implements Utterance {
			onend: (() => void) | null = null
			onerror: (() => void) | null = null
			lang = ""
			voice: unknown = null
			readonly text: string

			constructor(text: string) {
				this.text = text
			}
		}

		vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance)
		vi.stubGlobal("window", {
			speechSynthesis: {
				getVoices: voices,
				addEventListener: (_type: string, listener: () => void) => {
					listeners.add(listener)
				},
				removeEventListener: (_type: string, listener: () => void) => {
					listeners.delete(listener)
				},
				speak: (utterance: Utterance) => {
					queued.push(utterance)
				},
				cancel: () => {
					cancels += 1
				}
			}
		})

		return {
			queued,
			cancels: () => cancels,
			listeners: () => listeners.size,
			voicesChanged: () => {
				for (const listener of [...listeners]) listener()
			}
		}
	}

	it("calls done once for an utterance cancelled while speaking (error then end)", () => {
		const speech = stubSpeech(() => [{ lang: "en-GB", localService: true, default: true }])
		const engine = browserSpeechEngine()
		let done = 0

		expect(engine).toBeDefined()
		engine?.speak("Hello", "en-GB", () => {
			done += 1
		})
		expect(speech.queued[0]?.lang).toBe("en-GB")
		engine?.cancel()
		expect(speech.cancels()).toBe(1)
		speech.queued[0]?.onerror?.()
		speech.queued[0]?.onend?.()
		expect(done).toBe(1)
	})

	it("sets a voice on the device, never leaving the choice to the browser, and speaks nothing without one", () => {
		const remote = { lang: "de-DE", localService: false, default: false }
		const local = { lang: "en-US", localService: true, default: true }
		const speech = stubSpeech(() => [remote, local])
		const engine = browserSpeechEngine()
		const ends: ReadAloudEnd[] = []

		engine?.speak("Hallo", "de-DE", end => ends.push(end))
		expect(speech.queued[0]?.voice).toBe(local)

		const remoteOnly = stubSpeech(() => [remote])

		browserSpeechEngine()?.speak("Hallo", "de-DE", end => ends.push(end))
		expect(remoteOnly.queued).toHaveLength(0)
		expect(ends).toEqual(["noVoice"])
	})

	it("waits for the voice list the browser loads later", () => {
		vi.useFakeTimers()

		let voices: { lang: string; localService: boolean; default: boolean }[] = []
		const speech = stubSpeech(() => voices)
		const engine = browserSpeechEngine()
		const ends: ReadAloudEnd[] = []

		engine?.speak("Hello", "en-US", end => ends.push(end))
		expect(speech.queued).toHaveLength(0)
		voices = [{ lang: "en-US", localService: true, default: true }]
		speech.voicesChanged()
		expect(speech.queued[0]?.voice).toBe(voices[0])

		// A list that never comes: nothing is spoken once the wait is over.
		voices = []

		const none = stubSpeech(() => voices)

		browserSpeechEngine()?.speak("Hello", "en-US", end => ends.push(end))
		vi.advanceTimersByTime(VOICES_WAIT_MS)
		expect(none.queued).toHaveLength(0)
		expect(ends).toEqual(["noVoice"])
	})

	it("leaves no listener on the browser's speech engine once a voice list is read", () => {
		vi.useFakeTimers()

		let voices: { lang: string; localService: boolean; default: boolean }[] = []
		const speech = stubSpeech(() => voices)
		const engine = browserSpeechEngine()

		expect(speech.listeners()).toBe(0)
		engine?.speak("Hello", "en-US", () => undefined)
		expect(speech.listeners()).toBe(1)
		voices = [{ lang: "en-US", localService: true, default: true }]
		speech.voicesChanged()
		expect(speech.listeners()).toBe(0)
		engine?.speak("Again", "en-US", () => undefined)
		expect(speech.listeners()).toBe(0)
		expect(speech.queued).toHaveLength(2)
	})
})
