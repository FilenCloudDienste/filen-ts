import { createContext, use, useEffect, useState, useSyncExternalStore, type RefObject } from "react"
import { useOfficeSettings } from "@/features/office/lib/officeSettings"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import * as Comlink from "comlink"
import {
	addSectionOp,
	addSlideOp,
	deleteSlidesOp,
	duplicateSlideOps,
	newSlideLayout,
	nudgeSlidesOp,
	moveSlidesOp,
	removeSectionOp,
	renameSectionOp,
	resetSlideOps,
	setLayoutOps,
	toggleHiddenOp,
	type DeckOp,
	type MasterPlaceholderKind,
	type PresentationRefusal,
	type Section,
	type SlideRef
} from "@filen/office/core/presentation"
import {
	PresentationCallError,
	type CommandResult,
	type PresentationLayoutInfo,
	type PresentationSessionApi,
	type SaveResult
} from "@filen/office/dom/presentation"
import type { PresentationDocument, PresentationStore, ShowFrom } from "@filen/office/react/presentation"
import { narrowToAnyFile } from "@/features/drive/lib/download"
import { presentationSaveEdits, type PresentationSaveSource } from "@/features/drive/lib/previewSave.logic"
import { autosaveTier, type AutosaveTier } from "@/features/presentation/lib/autosavePolicy"
import type { PresentationZoomChange } from "@/features/presentation/lib/zoom"
import { createTextDrafts, type TextDrafts } from "@/features/presentation/lib/textDrafts"
import type { SelectionPaneStore } from "@/features/presentation/lib/selectionPane"
import type { AccessibilityPaneStore } from "@/features/presentation/lib/accessibilityPane"
import { usePresentationAutosave } from "@/features/presentation/hooks/usePresentationAutosave"
import type { PresentationClipboardCommands } from "@/features/presentation/hooks/usePresentationClipboard"
import { sdkApi } from "@/lib/sdk/client"
import { log } from "@/lib/log"
import { useLatestRef } from "@/lib/useLatestRef"
import type { PreviewKey } from "@/lib/i18n"

// The presentation editor's session on the page: the slide in view and the rail's selection, the commands (every
// one an op the worker applies, refused with a typed reason the user is told), undo and redo, and the save the
// overlay asks for (the worker writes the package to the upload's port; this page never holds it). Its value is
// given to the ribbon's group files and the menus through PresentationEditorContext, so a group file stays a pure
// list of groups whose controls read the editor where they render.

export interface PresentationEditing {
	// Saving is possible now (false after a rename to another format, or a save that failed for good).
	readonly writable: boolean
	// Renamed to another format while open: its changes can't be saved to it.
	readonly renamed: boolean
	readonly onDirtyChange: (dirty: boolean) => void
	readonly saveRef: RefObject<PresentationSaveSource | null>
	// Asks the overlay to save (File ▸ Save, an idle autosave); true when a save started.
	readonly onSave: () => boolean
	// A save the user asked for, resolved true once it stored the file; false when none could start or it failed.
	readonly requestSave: () => Promise<boolean>
	readonly onAutosave: () => boolean
}

export interface PresentationEditor {
	readonly store: PresentationStore
	readonly document: PresentationDocument
	// Commands are possible: the deck opened editable, the file may be saved, and no view-only reason holds.
	readonly editable: boolean
	// The slide in view, and its ref.
	readonly current: number
	readonly currentRef: SlideRef | undefined
	// The rail's selection in deck order (always holding the current slide while the deck has one).
	readonly selection: readonly SlideRef[]
	readonly selectedIndices: ReadonlySet<number>
	readonly layouts: readonly PresentationLayoutInfo[]
	// The layout of the slide in view, once it rendered.
	readonly currentLayout: SlideRef | undefined
	readonly canUndo: boolean
	readonly canRedo: boolean
	// pause and resume: a macro run and its prompt hold autosave (usePresentationAutosave).
	readonly autosave: { readonly tier: AutosaveTier; readonly active: boolean; readonly pause: () => void; readonly resume: () => void }
	// A save is in flight.
	readonly saving: boolean
	go: (index: number) => void
	extend: (index: number, mode: "range" | "toggle") => void
	selectAll: () => void
	// One op through the session; a refusal is told (a toast) before the answer resolves, a "locked" one by `locked`
	// when given (what the command's own refusal means).
	command: (op: DeckOp, locked?: PreviewKey) => Promise<CommandResult>
	// Runs ops in order (each its own step); `select`: the slide shown once they applied. False when one was refused.
	run: (ops: DeckOp | readonly DeckOp[], select?: number) => Promise<boolean>
	undo: () => void
	redo: () => void
	readonly slides: PresentationSlideCommands
	// What the overlay's save calls (the editor puts it in the overlay's ref while the deck can be saved).
	readonly saveSource: PresentationSaveSource | undefined
	// Text typed outside the text editor (an Outline view field) and not sent yet, and whether there is any: unsaved, as
	// the document's own `dirty` (never an autosave's start, which would send a field mid-word).
	readonly drafts: TextDrafts
	readonly drafted: boolean
}

// The slide commands on the selection (the rail's, the ribbon's and the keys').
export interface PresentationSlideCommands {
	// A new slide after the current one, on `layout` or the one PowerPoint would pick.
	readonly add: (layout?: SlideRef) => void
	readonly duplicate: () => void
	readonly remove: () => void
	readonly toggleHidden: () => void
	readonly setLayout: (layout: SlideRef) => void
	readonly reset: () => void
	readonly nudge: (step: -1 | 1 | "first" | "last") => void
	// The selection dropped before slide `before`.
	readonly moveTo: (before: number) => void
	// The section the current slide is in.
	readonly section: Section | undefined
	readonly addSection: (name: string) => void
	readonly renameSection: (name: string) => void
	readonly removeSection: () => void
}

// What the editor's frame shows, for the View tab and the menus.
export interface PresentationEditorView {
	readonly railOpen: boolean
	readonly notesOpen: boolean
	readonly toggleRail: () => void
	readonly toggleNotes: () => void
	readonly startShow: () => void
	// From a slide or as a custom show (the show's first slide without one), and with the presenter view (the Slide
	// Show tab).
	readonly startShowFrom: (from?: ShowFrom) => void
	readonly startPresenter?: (from: ShowFrom) => void
	// Rehearse Timings (the Slide Show tab).
	readonly startRehearsal?: () => void
	// Record Slide Show (the Slide Show tab), where the deck can keep narration.
	readonly startRecording?: (() => void) | undefined
	// Saves now (the overlay's save, as Mod+S).
	readonly save: () => void
	// Opens the section dialog for a new section at the current slide, or to rename its section.
	readonly askSection: (mode: "add" | "rename") => void
	// Opens the find field in place of the command row (with its replace field).
	readonly openFind: (replace: boolean) => void
	// The slide's zoom (View ▸ Zoom, the status bar, Ctrl+Plus and Ctrl+Minus).
	readonly zoom: PresentationZoomView
	// The Slide Master view (View ▸ Slide Master).
	readonly master: PresentationMasterView
	// View ▸ Presentation Views: Normal, Outline View or Slide Sorter.
	readonly mode: PresentationViewMode
	readonly setMode: (mode: PresentationViewMode) => void
}

// Normal: the slide with its rail; outline: the slides' titles and body text as one outline beside the slide; sorter:
// the slides as a grid of thumbnails in place of the slide.
export type PresentationViewMode = "normal" | "outline" | "sorter"

// The Slide Master view: the masters and layouts in the rail, one of them on the canvas, and its commands (the Slide
// Master tab's).
export interface PresentationMasterView {
	// The layout or master shown; undefined outside the view.
	readonly ref: SlideRef | undefined
	// The deck can show it (a PowerPoint deck: an OpenDocument presentation makes its layouts from page layouts).
	readonly available: boolean
	readonly open: () => void
	readonly close: () => void
	readonly show: (ref: SlideRef) => void
	readonly insertLayout: () => void
	readonly duplicateLayout: () => void
	readonly deleteLayout: () => void
	// Opens the rename dialog for the layout or master shown.
	readonly askRename: () => void
	readonly insertPlaceholder: (kind: MasterPlaceholderKind) => void
	readonly toggleTitle: () => void
	// A master's text placeholder (a layout's are inserted as placeholders).
	readonly toggleText: () => void
	readonly toggleFooters: () => void
}

export interface PresentationZoomView {
	// Screen px per slide px as shown (the fitting zoom while fitting).
	readonly scale: number
	readonly fit: boolean
	readonly set: (change: PresentationZoomChange) => void
}

export interface PresentationEditorScope {
	readonly editor: PresentationEditor
	readonly view: PresentationEditorView
	// Cut, Copy and Paste for the ribbon and the menus (hooks/usePresentationClipboard.ts).
	readonly clipboard?: PresentationClipboardCommands
	// The Selection Pane's state for this editor (lib/selectionPane.ts): Home ▸ Arrange and the Arrange tab open it.
	readonly selectionPane?: SelectionPaneStore
	// The Accessibility pane's state for this editor (lib/accessibilityPane.ts): Review ▸ Check Accessibility opens it.
	readonly accessibilityPane?: AccessibilityPaneStore
}

export const PresentationEditorContext = createContext<PresentationEditorScope | null>(null)

// The editor around a ribbon control or menu entry; undefined outside one (the viewer's command bar).
export function usePresentationEditor(): PresentationEditorScope | undefined {
	return use(PresentationEditorContext) ?? undefined
}

// A new section's id as PresentationML writes one ({GUID}, upper case).
function newSectionId(): string {
	return `{${crypto.randomUUID().toUpperCase()}}`
}

// The section a slide is in: the one listing it, else (a slide before the first section's own) the first.
export function sectionOf(sections: readonly Section[], ref: SlideRef | undefined): Section | undefined {
	if (ref === undefined || sections.length === 0) {
		return undefined
	}

	return sections.find(section => section.slides.includes(ref)) ?? sections[0]
}

const REFUSAL_KEYS: Partial<Record<PresentationRefusal, PreviewKey>> = {
	viewOnly: "previewPptxEditorRefusedViewOnly",
	locked: "previewPptxEditorRefusedLocked",
	notImplemented: "previewPptxEditorRefusedUnsupported",
	unsupported: "previewPptxEditorRefusedUnsupported",
	invalidValue: "previewSheetChartValueInvalid",
	tooLarge: "previewPptxEditorRefusedTooLarge",
	tooDeep: "previewPptxEditorRefusedTooLarge",
	stale: "previewPptxEditorRefusedStale",
	notFound: "previewPptxEditorRefusedStale",
	malformed: "previewPptxEditorRefusedMalformed"
}

// A command the session could not answer: the reason a worker call error carries (a session closed meanwhile), else
// "failed".
export function commandFailure(error: unknown): CommandResult {
	return { ok: false, refusal: error instanceof PresentationCallError ? error.reason : "failed" }
}

// Whether a refusal is told: not one a closed session gave (the file closed meanwhile; nothing the user did was refused).
export function refusalToTell(refusal: PresentationRefusal): boolean {
	return refusal !== "closed"
}

// The detail the engine names a refusal by (which shape blocked it): English, for the log and bug reports, never shown.
function logRefusalDetail(what: string, result: Extract<CommandResult, { ok: false }>): void {
	if (result.detail !== undefined) {
		log.info("presentation", `${what} was refused`, { refusal: result.refusal, detail: result.detail })
	}
}

export function refusalKey(refusal: PresentationRefusal): PreviewKey {
	return REFUSAL_KEYS[refusal] ?? "previewPptxEditorRefused"
}

// The slide shown once `op` deleted its slides from `order`: the one now in the first deleted one's place, else the last.
export function slideAfterDelete(order: readonly SlideRef[], op: { readonly slides: readonly SlideRef[] }): number {
	const first = order.findIndex(ref => ref === op.slides[0])

	return Math.max(0, Math.min(first, order.length - op.slides.length - 1))
}

const NO_LAYOUTS: readonly PresentationLayoutInfo[] = []

function opList(ops: DeckOp | readonly DeckOp[]): readonly DeckOp[] {
	return "family" in ops ? [ops] : ops
}

// The text editing store as the session path needs it (react/presentation's TextEditing): the open body's pending text
// is sent before any other command, undo, redo or save, and undo/redo with a body open are its own.
export interface PresentationTextFlush {
	readonly active: { undo(): Promise<CommandResult>; redo(): Promise<CommandResult> } | undefined
	flush(): Promise<void>
	// A command through the session after the open body's pending text, naming the body so its answer reseeds it.
	command(op: DeckOp, session: PresentationSessionApi): Promise<CommandResult>
}

export interface PresentationSessionInput {
	readonly store: PresentationStore
	readonly text?: PresentationTextFlush
	readonly document: PresentationDocument
	// The file may be saved here now, and no reason outside the deck keeps it view-only.
	readonly writable: boolean
	// Asks the overlay to save (an idle autosave); undefined: nothing autosaves (a view-only deck).
	readonly onAutosave: (() => boolean) | undefined
}

export function usePresentationSession({
	store,
	document: deck,
	text,
	writable,
	onAutosave
}: PresentationSessionInput): PresentationEditor {
	const { t } = useTranslation("preview")
	const [currentState, setCurrentState] = useState<{ readonly ref: SlideRef | undefined; readonly index: number }>({
		ref: undefined,
		index: 0
	})
	// Selected besides the current slide, and where a Shift range starts.
	const [extra, setExtra] = useState<{ readonly refs: ReadonlySet<SlideRef>; readonly anchor: SlideRef | undefined }>({
		refs: new Set(),
		anchor: undefined
	})
	const [saving, setSaving] = useState(false)
	const [drafts] = useState(createTextDrafts)
	const drafted = useSyncExternalStore(drafts.subscribe, drafts.pending)
	// The saved file's range port belongs to this editor: closed when it unmounts.
	const [token] = useState(() => crypto.randomUUID())
	const slides = deck.slides
	const count = slides.length
	const found = currentState.ref === undefined ? -1 : slides.findIndex(slide => slide.ref === currentState.ref)
	const current = found >= 0 ? found : Math.min(currentState.index, Math.max(0, count - 1))
	const currentRef = slides[current]?.ref

	// The slide in view is followed by its ref, so a move, an add or a delete before it keeps it in view; the first
	// slide list (and a deleted current slide) gives it one.
	if (currentRef !== undefined && currentState.ref !== currentRef) {
		setCurrentState({ ref: currentRef, index: current })
	}
	const info = deck.info
	const editable = writable && info?.editable === true
	const present = new Set(slides.map(slide => slide.ref))
	const selection: SlideRef[] = []
	const selectedIndices = new Set<number>()

	slides.forEach((slide, index) => {
		if (index === current || extra.refs.has(slide.ref)) {
			selection.push(slide.ref)
			selectedIndices.add(index)
		}
	})

	const autosaveDelayMs = useOfficeSettings().autosaveDelayMs
	const tier = autosaveTier(info?.packageBytes ?? 0, info?.protection.encrypted ?? false, autosaveDelayMs)
	const autosave = usePresentationAutosave({
		tier,
		revision: deck.revision,
		dirty: deck.dirty,
		dirtyBytes: deck.dirtyBytes,
		canSave: editable && !saving,
		onAutosave
	})
	const settled = useLatestRef(autosave.settled)

	// The overlay's save asks the session for one save at a time; how it ended feeds the autosave times.
	const session = deck.session
	const saveSource: PresentationSaveSource | undefined =
		session === undefined
			? undefined
			: async ({ auto }) => {
					await drafts.flush()
					await text?.flush()

					const edits = presentationSaveEdits(
						session,
						(port, file) => {
							void sdkApi
								.openRangePort(Comlink.transfer(port, [port]), narrowToAnyFile(file), token)
								.catch((error: unknown) => {
									log.warn("presentation", "the saved file's range port did not open", { error })
								})
						},
						auto
					)

					setSaving(true)
					void edits.result
						.catch((): SaveResult => ({ kind: "refused", reason: "failed" }))
						.then(result => {
							setSaving(false)
							settled.current({ stored: result.kind === "written", failed: result.kind === "refused" })
						})

					return edits
				}

	useEffect(
		() => () => {
			void sdkApi.cancelPreviewDownload(token)
		},
		[token]
	)

	const go = (index: number): void => {
		if (count === 0) {
			return
		}

		const clamped = Math.min(Math.max(0, index), count - 1)

		setCurrentState({ ref: slides[clamped]?.ref, index: clamped })
		setExtra({ refs: new Set(), anchor: slides[clamped]?.ref })
	}

	const extend = (index: number, mode: "range" | "toggle"): void => {
		const target = slides[index]?.ref

		if (target === undefined) {
			return
		}

		if (mode === "toggle") {
			const refs = new Set(extra.refs)

			if (index === current) {
				// The current slide leaves the selection: the next selected one becomes current.
				const next = selection.find(ref => ref !== target)

				if (next === undefined) {
					return
				}

				// A range and Select All hold the current slide too.
				refs.delete(target)
				refs.delete(next)
				setCurrentState({ ref: next, index: slides.findIndex(slide => slide.ref === next) })
				setExtra({ refs, anchor: next })

				return
			}

			if (refs.has(target)) {
				refs.delete(target)
			} else {
				refs.add(target)
			}

			setExtra({ refs, anchor: target })
			setCurrentState({ ref: currentRef, index: current })

			return
		}

		const anchorIndex = extra.anchor === undefined ? current : slides.findIndex(slide => slide.ref === extra.anchor)
		const from = Math.min(anchorIndex < 0 ? current : anchorIndex, index)
		const to = Math.max(anchorIndex < 0 ? current : anchorIndex, index)
		const refs = new Set<SlideRef>()

		for (let at = from; at <= to; at++) {
			const ref = slides[at]?.ref

			if (ref !== undefined) {
				refs.add(ref)
			}
		}

		setCurrentState({ ref: target, index })
		setExtra({ refs, anchor: extra.anchor ?? currentRef })
	}

	const selectAll = (): void => {
		setExtra({ refs: present, anchor: currentRef })
	}

	// One op through the session; a refusal is told before the answer resolves.
	const command = async (op: DeckOp, locked?: PreviewKey): Promise<CommandResult> => {
		if (session === undefined || !editable) {
			return { ok: false, refusal: "viewOnly" }
		}

		const result = await (text === undefined ? session.command(op) : text.command(op, session)).catch(
			(error: unknown): CommandResult => {
				log.warn("presentation", "a command failed", { error })

				return commandFailure(error)
			}
		)

		if (!result.ok) {
			logRefusalDetail("a command", result)

			if (refusalToTell(result.refusal)) {
				toast.error(t(result.refusal === "locked" && locked !== undefined ? locked : refusalKey(result.refusal)))
			}
		}

		return result
	}

	const run = async (ops: DeckOp | readonly DeckOp[], select?: number): Promise<boolean> => {
		const list = opList(ops)

		if (session === undefined || !editable || list.length === 0) {
			return false
		}

		for (const op of list) {
			if (!(await command(op)).ok) {
				return false
			}
		}

		if (select !== undefined) {
			const index = Math.max(0, select)

			// The slide list the store holds after the ops' "changed" events (they arrive before the answers).
			const now = store.getSnapshot().slides

			setCurrentState({ ref: now[Math.min(index, now.length - 1)]?.ref, index })
			setExtra({ refs: new Set(), anchor: undefined })
		}

		return true
	}

	const step = (direction: "undo" | "redo"): void => {
		if (session === undefined || !editable) {
			return
		}

		const take = (): Promise<CommandResult> => {
			// A body open in the text editor: its own step (it sends its text first and reseeds from the answer).
			const history = text?.active ?? session

			return direction === "undo" ? history.undo() : history.redo()
		}
		// Text typed in a field and not sent is the latest step: it goes in first. Refused (the user was told), it left no
		// step, and the one before it is not what was asked for.
		const sent = drafts.send()
		const stepped = sent === undefined ? take() : sent.then(taken => (taken ? take() : undefined))

		void stepped
			.then(result => {
				if (result !== undefined && !result.ok) {
					logRefusalDetail(direction, result)
					toast.error(t(refusalKey(result.refusal)))
				}
			})
			.catch((error: unknown) => {
				log.warn("presentation", `${direction} failed`, { error })
			})
	}

	const order = slides.map(slide => slide.ref)
	const sections = info?.sections ?? []
	const section = sectionOf(sections, currentRef)
	const lastSelected = selection.length === 0 ? current : slides.findIndex(slide => slide.ref === selection.at(-1))
	const commands: PresentationSlideCommands = {
		add: layout => {
			const chosen =
				layout ??
				newSlideLayout(info?.layouts ?? NO_LAYOUTS, currentRef === undefined ? undefined : deck.renders.get(currentRef)?.layout)

			if (chosen !== undefined) {
				void run(addSlideOp(count === 0 ? 0 : current + 1, chosen), count === 0 ? 0 : current + 1)
			}
		},
		duplicate: () => {
			const ops = duplicateSlideOps(order, selection)

			void run(ops, lastSelected + 1)
		},
		remove: () => {
			const op = deleteSlidesOp(order, selection)

			if (op !== undefined) {
				void run(op, slideAfterDelete(order, op))
			}
		},
		toggleHidden: () => {
			const op = toggleHiddenOp(slides, selection)

			if (op !== undefined) {
				void run(op)
			}
		},
		setLayout: layout => {
			void run(setLayoutOps(order, selection, layout))
		},
		reset: () => {
			void run(resetSlideOps(order, selection))
		},
		nudge: step => {
			const op = nudgeSlidesOp(order, selection, step)

			if (op !== undefined) {
				void run(op)
			}
		},
		moveTo: before => {
			const op = moveSlidesOp(order, selection, before)

			if (op !== undefined) {
				void run(op)
			}
		},
		section,
		addSection: name => {
			const op = addSectionOp(
				order,
				sections,
				current,
				{ id: newSectionId(), name: name.trim() === "" ? t("previewPptxEditorUntitledSection") : name.trim() },
				t("previewPptxEditorDefaultSection"),
				newSectionId()
			)

			if (op !== undefined) {
				void run(op)
			}
		},
		renameSection: name => {
			const op = section === undefined ? undefined : renameSectionOp(sections, section.id, name)

			if (op !== undefined) {
				void run(op)
			}
		},
		removeSection: () => {
			const op = section === undefined ? undefined : removeSectionOp(order, sections, section.id)

			if (op !== undefined) {
				void run(op)
			}
		}
	}

	return {
		store,
		document: deck,
		saveSource,
		drafts,
		drafted,
		slides: commands,
		editable,
		current,
		currentRef,
		selection,
		selectedIndices,
		layouts: info?.layouts ?? NO_LAYOUTS,
		currentLayout: currentRef === undefined ? undefined : deck.renders.get(currentRef)?.layout,
		canUndo: editable && deck.canUndo,
		canRedo: editable && deck.canRedo,
		autosave: { tier, active: autosave.active, pause: autosave.pause, resume: autosave.resume },
		saving,
		go,
		extend,
		selectAll,
		command,
		run,
		undo: () => {
			step("undo")
		},
		redo: () => {
			step("redo")
		}
	}
}
