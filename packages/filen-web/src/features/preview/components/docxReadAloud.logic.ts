import { docxSpokenParagraphs, type DocxSpokenParagraph, type PagedEditor } from "@filen/office/core/docx/paged"

// Word's Read Aloud (Review > Speech): the document read from the selection, or from the caret to the end of the
// story, by the browser's own speech engine with a voice on the device only (a network voice, which some browsers
// list, would send the text to a speech service). One utterance per paragraph, a long one cut at sentence ends (some
// engines stop a long utterance partway); the next is made only when the one before ends, so a long document is never
// held as speech at once.

// A paragraph longer than this is spoken a sentence (or several short ones) at a time.
export const MAX_UTTERANCE_CHARS = 280
// How long the browser's voice list is waited for once (some load it after the page).
export const VOICES_WAIT_MS = 2000

// How an utterance ended: spoken (or failed, or cancelled), or not spoken for want of a voice on the device.
export type ReadAloudEnd = "ended" | "noVoice"

// The speech engine: the browser's, or a stand-in in tests.
export interface ReadAloudEngine {
	// Speaks `text`; `done` is called once when it ended or failed.
	readonly speak: (text: string, language: string | undefined, done: (end: ReadAloudEnd) => void) => void
	readonly cancel: () => void
}

export interface ReadAloudStore {
	readonly get: () => boolean
	readonly subscribe: (listener: () => void) => () => void
}

export interface DocxReadAloud extends ReadAloudStore {
	// Reads `paragraphs` (stops what is being read first).
	readonly start: (paragraphs: Iterator<DocxSpokenParagraph>) => void
	readonly stop: () => void
}

// What voice picking reads of a SpeechSynthesisVoice.
export interface ReadAloudVoice {
	readonly lang: string
	readonly localService: boolean
	readonly default: boolean
}

const languageTag = (tag: string): string => tag.replaceAll("_", "-").toLowerCase()

// The voice that reads `language`: of the voices on the device only, one for the language, else for its primary
// language, else the device's default, else any; undefined where the device has none.
export function localVoice<V extends ReadAloudVoice>(voices: readonly V[], language: string | undefined): V | undefined {
	const local = voices.filter(voice => voice.localService)

	if (language !== undefined) {
		const wanted = languageTag(language)
		const primary = wanted.split("-")[0] ?? wanted
		const exact = local.find(voice => languageTag(voice.lang) === wanted)

		if (exact !== undefined) return exact

		const near = local.find(voice => (languageTag(voice.lang).split("-")[0] ?? "") === primary)

		if (near !== undefined) return near
	}

	return local.find(voice => voice.default) ?? local[0]
}

// The browser's engine, or undefined where it has none.
export function browserSpeechEngine(): ReadAloudEngine | undefined {
	if (typeof window === "undefined" || !("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") return undefined

	const synthesis = window.speechSynthesis
	// Held until it ends: an utterance nothing references may be collected before its end event fires.
	let current: SpeechSynthesisUtterance | null = null
	// Bumped per cancel: an utterance still waiting for the voice list is then not spoken.
	let generation = 0
	// The voice list is read per utterance (the browser keeps it, so voices installed meanwhile are seen and no
	// listener outlives the engine); an empty one is waited for once.
	let waited = false

	const withVoices = (apply: (list: readonly SpeechSynthesisVoice[]) => void): void => {
		const known = synthesis.getVoices()

		if (known.length > 0 || waited) {
			apply(known)

			return
		}

		let settled = false
		const settle = (): void => {
			if (settled) return

			settled = true
			waited = true
			clearTimeout(timer)
			synthesis.removeEventListener("voiceschanged", settle)
			apply(synthesis.getVoices())
		}
		const timer = setTimeout(settle, VOICES_WAIT_MS)

		synthesis.addEventListener("voiceschanged", settle)
	}

	return {
		speak: (text, language, done) => {
			const own = generation

			withVoices(list => {
				if (own !== generation) return

				const voice = localVoice(list, language)

				// No voice on the device: nothing is spoken rather than the browser choosing a network voice.
				if (voice === undefined) {
					done("noVoice")

					return
				}

				const utterance = new SpeechSynthesisUtterance(text)
				let ended = false
				const end = (): void => {
					if (ended) return

					ended = true

					if (current === utterance) current = null

					done("ended")
				}

				utterance.voice = voice
				utterance.lang = voice.lang
				utterance.onend = end
				utterance.onerror = end
				current = utterance
				synthesis.speak(utterance)
			})
		},
		cancel: () => {
			generation += 1
			current = null
			synthesis.cancel()
		}
	}
}

let sentences: Intl.Segmenter | undefined = undefined

// `text` in pieces of at most MAX_UTTERANCE_CHARS where its sentences allow (a longer sentence stays whole).
export function utterancePieces(text: string): string[] {
	if (text.length <= MAX_UTTERANCE_CHARS) return [text]

	// Sentence ends are found the same way across languages (Unicode text segmentation).
	sentences ??= new Intl.Segmenter(undefined, { granularity: "sentence" })

	const pieces: string[] = []
	let piece = ""

	for (const { segment } of sentences.segment(text)) {
		if (piece !== "" && piece.length + segment.length > MAX_UTTERANCE_CHARS) {
			pieces.push(piece.trim())
			piece = ""
		}

		piece += segment
	}

	if (piece.trim() !== "") pieces.push(piece.trim())

	return pieces
}

// `onNoVoice`: reading stopped as the device has no voice to read with.
export function createDocxReadAloud(engine: ReadAloudEngine, onNoVoice?: () => void): DocxReadAloud {
	let reading = false
	// Bumped per start and stop: a late end of an utterance cancelled before is ignored.
	let run = 0
	const listeners = new Set<() => void>()

	const publish = (next: boolean): void => {
		if (next === reading) return

		reading = next

		for (const listener of listeners) listener()
	}

	const stop = (): void => {
		run += 1

		if (!reading) return

		engine.cancel()
		publish(false)
	}

	return {
		get: () => reading,
		subscribe: listener => {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		},
		start: paragraphs => {
			stop()

			const own = run
			let pending: string[] = []
			let language: string | undefined = undefined

			const next = (end: ReadAloudEnd): void => {
				if (own !== run) return

				if (end === "noVoice") {
					run += 1
					publish(false)
					onNoVoice?.()

					return
				}

				let text = pending.shift()

				while (text === undefined) {
					const paragraph = paragraphs.next()

					if (paragraph.done === true) {
						publish(false)

						return
					}

					// Without one the device's default voice reads it.
					language = paragraph.value.language
					pending = utterancePieces(paragraph.value.text)
					text = pending.shift()
				}

				engine.speak(text, language, next)
			}

			publish(true)
			next("ended")
		},
		stop
	}
}

// What Read Aloud reads in the story being edited: the selection, or from the caret to the story's end.
export function readAloudParagraphs(editor: PagedEditor): Iterator<DocxSpokenParagraph> {
	const session = editor.session
	const { from, to, empty } = session.state.selection

	return docxSpokenParagraphs(session, from, empty ? session.state.doc.content.size : to, editor.edits.view)
}
