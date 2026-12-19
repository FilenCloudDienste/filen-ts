import { docxSpokenParagraphs, type DocxSpokenParagraph, type PagedEditor } from "@filen/office/core/docx/paged"

// Word's Read Aloud (Review > Speech): the document read from the selection, or from the caret to the end of the
// story, by the browser's own speech engine (no text leaves the device through the app). One utterance per
// paragraph, a long one cut at sentence ends (some engines stop a long utterance partway); the next is made only
// when the one before ends, so a long document is never held as speech at once.

// A paragraph longer than this is spoken a sentence (or several short ones) at a time.
export const MAX_UTTERANCE_CHARS = 280

// The speech engine: the browser's, or a stand-in in tests.
export interface ReadAloudEngine {
	// Speaks `text`; `done` is called once when it ended or failed.
	readonly speak: (text: string, language: string | undefined, done: () => void) => void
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

// The browser's engine, or undefined where it has none.
export function browserSpeechEngine(): ReadAloudEngine | undefined {
	if (typeof window === "undefined" || !("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") return undefined

	const synthesis = window.speechSynthesis
	// Held until it ends: an utterance nothing references may be collected before its end event fires.
	let current: SpeechSynthesisUtterance | null = null

	return {
		speak: (text, language, done) => {
			const utterance = new SpeechSynthesisUtterance(text)
			let ended = false
			const end = (): void => {
				if (ended) return

				ended = true

				if (current === utterance) current = null

				done()
			}

			if (language !== undefined) utterance.lang = language

			utterance.onend = end
			utterance.onerror = end
			current = utterance
			synthesis.speak(utterance)
		},
		cancel: () => {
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

export function createDocxReadAloud(engine: ReadAloudEngine): DocxReadAloud {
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

			const next = (): void => {
				if (own !== run) return

				let text = pending.shift()

				while (text === undefined) {
					const paragraph = paragraphs.next()

					if (paragraph.done === true) {
						publish(false)

						return
					}

					// Without one the engine reads in its default voice.
					language = paragraph.value.language
					pending = utterancePieces(paragraph.value.text)
					text = pending.shift()
				}

				engine.speak(text, language, next)
			}

			publish(true)
			next()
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
