import { useState, type RefObject } from "react"
import * as Comlink from "comlink"
import type { MacroProjectHost } from "@filen/office/core/macros/bridge/protocol"
import type { TextEditing } from "@filen/office/react/presentation"
import type { PresentationDocument, PresentationMacroRequest } from "@filen/office/react/presentation"
import { narrowToAnyFile } from "@/features/drive/lib/download"
import type { DriveItem } from "@/features/drive/lib/item"
import { setMacroChromeInert } from "@/features/office/macros/chromeInert"
import { useMacroDocument, type MacroDocument, type MacroDocumentRead } from "@/features/office/macros/useMacroDocument"
import type { MacroTriggerShape } from "@/features/office/macros/runController"
import { DEFAULT_SLIDE_SIZE } from "@/features/presentation/components/deckChrome.logic"
import type { PresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import { DeckMacroHost, deckTriggerShape } from "@/features/presentation/lib/macroDeck"
import { log } from "@/lib/log"
import { sdkApi } from "@/lib/sdk/client"
import { useLatestRef } from "@/lib/useLatestRef"

// The editor's macros: the deck's project inspected from the stored file (through a range port, so a large deck is never
// read whole), the run's host over the editor's session, and the click actions that name a macro. Only a click on a
// shown, visible shape (in the slide show, or a Ctrl+click in the editor) can start one; hover actions never reach here.

export interface DeckMacrosInput {
	readonly deck: PresentationDocument
	readonly editor: PresentationEditor
	readonly text: TextEditing
	readonly item: DriveItem
	readonly fileName: string
	// A public link's file: read anonymously, and its consent is never remembered (it has no uuid of the user's own).
	readonly anon: boolean
	readonly rootRef: RefObject<HTMLElement | null>
	readonly focusDocument: () => void
	// The overlay's save: true once it stored the file, false when none could start or it failed.
	readonly requestSave: () => Promise<boolean>
}

export interface DeckMacros {
	readonly macros: MacroDocument
	// A click action naming a macro; false when macros are not enabled (the click is a refused action then).
	readonly onMacroAction: (request: PresentationMacroRequest) => Promise<boolean>
}

// A trigger whose shape is not known: treated as hidden, so it never runs.
const UNKNOWN_SHAPE: MacroTriggerShape = Object.freeze({
	hidden: true,
	x: 0,
	y: 0,
	width: 0,
	height: 0,
	area: Object.freeze({ x: 0, y: 0, width: 0, height: 0 }),
	fillAlpha: undefined,
	lineAlpha: undefined,
	visibleText: false,
	picture: false
})

// The object model a deck's project loads with: LibreOffice Basic's in an OpenDocument presentation, PowerPoint's
// otherwise. Read once the deck is open (only an open deck that has a project is ever inspected).
function projectHostOf(deck: PresentationDocument): MacroProjectHost {
	return deck.info?.format === "odp" ? "basic" : "powerpoint"
}

// A password-encrypted OpenDocument deck's decrypted package from its session (its own copy, handed over), else the
// stored file, read through a range port the SDK worker serves until the inspection ends; only a deck the reader found
// a project in is inspected (no worker, no reads for any other).
async function readDeck(deck: PresentationDocument, item: DriveItem, anon: boolean): Promise<MacroDocumentRead | null> {
	if (deck.info?.macros !== true) {
		return null
	}

	if (deck.info.format === "odp") {
		const session = deck.session

		if (session === undefined) {
			return null
		}

		const own = await session.macroPackage().catch((e: unknown) => {
			log.warn("macros", "the deck's package could not be read for its macros", e)

			return null
		})

		if (own !== null) {
			const bytes =
				own.bytes.buffer instanceof ArrayBuffer
					? new Uint8Array(own.bytes.buffer, own.bytes.byteOffset, own.bytes.length)
					: own.bytes.slice()

			return { input: bytes, transfer: true }
		}
	}

	const file = narrowToAnyFile(item)
	const token = crypto.randomUUID()
	const { port1, port2 } = new MessageChannel()
	const transferred = Comlink.transfer(port1, [port1])

	try {
		if (anon) await sdkApi.openLinkedRangePortAnon(transferred, file, token)
		else await sdkApi.openRangePort(transferred, file, token)
	} catch {
		port2.close()

		return null
	}

	return {
		input: { kind: "range", port: port2, size: Number(file.size) },
		release: () => {
			void sdkApi.cancelPreviewDownload(token)
		}
	}
}

// The read-only viewer's macros: the banner and View code, never a run (no host to run on, no consent asked).
export function useDeckMacroViewer(input: {
	readonly deck: PresentationDocument
	readonly item: DriveItem | undefined
	readonly fileName: string
	readonly anon: boolean
}): MacroDocument {
	const latest = useLatestRef(input)

	return useMacroDocument({
		projectHost: projectHostOf(input.deck),
		fileName: input.fileName,
		fileUuid: null,
		read: () => {
			const { deck, item, anon } = latest.current

			return item === undefined ? Promise.resolve(null) : readDeck(deck, item, anon)
		},
		adapter: undefined
	})
}

export function useDeckMacros(input: DeckMacrosInput): DeckMacros {
	const latest = useLatestRef(input)
	const [host] = useState(
		() =>
			new DeckMacroHost({
				session: () => latest.current.deck.session,
				deck: () => {
					const info = latest.current.deck.info

					return info === undefined ? undefined : { size: info.size, format: info.format }
				},
				layouts: () => latest.current.editor.layouts,
				editable: () => latest.current.editor.editable,
				// The store's snapshot, not the rendered deck's: a command's "changed" event reaches the store before its
				// answer, while a render may not have committed yet.
				revision: () => latest.current.editor.store.getSnapshot().revision,
				step: () => latest.current.editor.store.getSnapshot().step,
				flushText: () => latest.current.text.flush(),
				command: async (op, group) => {
					const { text, editor } = latest.current
					const session = editor.store.getSnapshot().session

					return session === undefined ? { ok: false, refusal: "closed" } : text.command(op, session, group)
				},
				undo: async top => {
					const { text, deck } = latest.current
					const session = deck.session

					if (text.active !== undefined) return text.active.undo(top)

					return session === undefined ? { ok: false, refusal: "closed" } : session.undo(undefined, top)
				},
				fileName: () => latest.current.fileName,
				pauseAutosave: () => {
					latest.current.editor.autosave.pause()
				},
				resumeAutosave: () => {
					latest.current.editor.autosave.resume()
				},
				setChromeInert: inert => {
					setMacroChromeInert(latest.current.rootRef.current, inert)
				},
				focusDocument: () => {
					latest.current.focusDocument()
				},
				save: async () => {
					const { editor, text, requestSave } = latest.current

					// Nothing unsaved (the user saved the run's changes already): kept as they are. The overlay's save
					// starts nothing then and resolves false.
					if (!editor.store.getSnapshot().dirty && !text.pending && !editor.drafted) {
						return
					}

					if (!(await requestSave())) {
						throw new Error("the save did not store the file")
					}
				}
			})
	)

	const read = (): Promise<MacroDocumentRead | null> => readDeck(latest.current.deck, latest.current.item, latest.current.anon)

	const macros = useMacroDocument({
		projectHost: projectHostOf(input.deck),
		fileName: input.fileName,
		fileUuid: input.anon ? null : input.item.data.uuid,
		read,
		adapter: host.adapter
	})

	return {
		macros,
		onMacroAction: async request => {
			if (!macros.enabled) {
				return false
			}

			if (request.trigger.kind === "refused") {
				// A hover action never runs and says nothing; any other refusal names a procedure of another file or project.
				if (request.trigger.reason === "notInFile") macros.notInFile()

				return true
			}

			const size = latest.current.deck.info?.size ?? DEFAULT_SLIDE_SIZE
			const shape = request.layer === undefined ? UNKNOWN_SHAPE : deckTriggerShape(request.layer, size, request.opacity)
			const { library, module, procedure } = request.trigger
			const outcome = await macros.trigger(
				{ procedure, ...(module === undefined ? {} : { module }), ...(library === undefined ? {} : { library }) },
				shape
			)

			return outcome !== "disabled"
		}
	}
}
