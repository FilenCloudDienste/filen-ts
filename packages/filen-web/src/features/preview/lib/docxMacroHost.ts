import type { MacroProjectHost, MacroRunInit } from "@filen/office/core/macros/bridge/protocol"
import { macroButtonHidden, macroButtonName, macroButtonTextShown, shownFieldText } from "@filen/office/core/docx"
import { docxSchema } from "@filen/office/core/docx/edit"
import { docxMacroDrawing, docxTextBackdrop, type PagedEditor } from "@filen/office/core/docx/paged"
import { basicTriggerTarget } from "@filen/office/core/macros/basic/odf"
import type { DocxObjectPress } from "@filen/office/react/docx/editor"
import { MacroDocxBridge, type MacroDocxAnswer, type MacroDocxRefusalKind } from "@filen/office/dom/docx/macroBridge"
import { MacroBridgeRefusal, macroRefusal, type MacroDocxBridgeHost } from "@/features/office/macros/bridge"
import {
	MACRO_TRIGGER_MIN_ALPHA,
	type MacroGroupEnd,
	type MacroHostAdapter,
	type MacroTriggerReference,
	type MacroTriggerShape
} from "@/features/office/macros/runController"
import type { PreviewKey } from "@/lib/i18n"
import { log } from "@/lib/log"

// The Word editor's side of a macro run (runController.ts): the run's one transaction on the main story
// (MacroDocxBridge), the editor's autosave and chrome, and its save. One host for the editor's life; the editor it
// edits is attached as it opens (a reopen attaches the new one).
//
// - A run starts on the editor attached then. Its writes are one transaction applied at the run's end as one undo step,
//   judged by the session's gates as a user's edit; a run whose editor was replaced meanwhile applies nothing.
// - The run's step growing past what one undo step holds stops the run (the controller's overflow), and nothing of it
//   is applied.
// - [Undo run] takes the run's step back while it is the last one, and has nothing to do where the user's own undo did;
//   once the document was edited since, it fails and the prompt stays.
// - [Keep changes] holds once the document is stored: nothing unsaved is already stored; otherwise the overlay saves it
//   after any save in flight, and the prompt holds until that save stored the file.

export interface DocxMacroHostHooks {
	// The file's name, Document.Name.
	fileName(): string
	// Autosave held from a run's start until the prompt is answered (a pending timer cancelled, not deferred).
	setAutosavePaused(paused: boolean): void
	// The ribbon and every capture-phase shortcut layer (KeyTips) inert, or restored.
	setChromeInert(inert: boolean): void
	// Keyboard focus to the document's text, the view staying where it is; nothing where that opens an on-screen keyboard.
	focusDocument(): void
	// Saves through the overlay's save path as the user's own save, after any in flight: resolved with whether the file
	// was stored (true too when that one left nothing unsaved).
	save(): Promise<boolean>
}

const UNDO_FAILED = "The macro's changes can't be undone as one step anymore"
const SAVE_FAILED = "The document could not be saved now"

const REFUSALS: Readonly<Record<MacroDocxRefusalKind, PreviewKey>> = {
	notRunning: "previewOfficeMacroRefusedDocNotRunning",
	outside: "previewOfficeMacroRefusedDocOutside",
	finalMark: "previewOfficeMacroRefusedDocFinalMark",
	readTooLong: "previewOfficeMacroRefusedDocReadTooLong",
	readOnly: "previewOfficeMacroRefusedDocReadOnly",
	authorNeeded: "previewOfficeMacroRefusedDocAuthorNeeded",
	protected: "previewOfficeMacroRefusedDocProtected",
	formattingRestricted: "previewOfficeMacroRefusedDocFormattingRestricted",
	styleLocked: "previewOfficeMacroRefusedDocStyleLocked",
	structure: "previewOfficeMacroRefusedDocStructure",
	control: "previewOfficeMacroRefusedDocControl",
	deleted: "previewOfficeMacroRefusedDocDeleted",
	badText: "previewOfficeMacroRefusedDocBadText",
	fontName: "previewOfficeMacroRefusedDocFontName",
	fontSize: "previewOfficeMacroRefusedDocFontSize",
	styleUnknown: "previewOfficeMacroRefusedDocStyleUnknown",
	tooLarge: "previewOfficeMacroRefusedDocTooLarge"
}

function answer<T extends object>(result: MacroDocxAnswer<T>): T | MacroBridgeRefusal {
	return "refused" in result ? macroRefusal(REFUSALS[result.refused]) : result
}

const NO_HOOKS: DocxMacroHostHooks = Object.freeze({
	fileName: () => "",
	setAutosavePaused: () => undefined,
	setChromeInert: () => undefined,
	focusDocument: () => undefined,
	save: () => Promise.resolve(false)
})

export class DocxMacroHost {
	private hooks: DocxMacroHostHooks = NO_HOOKS
	private editor: PagedEditor | undefined = undefined
	// The run's bridge and the editor it was made on.
	private run:
		| {
				readonly bridge: MacroDocxBridge
				readonly editor: PagedEditor
				// The body's length and selection as the run began (its own last one while another story is edited).
				readonly start: NonNullable<MacroRunInit["docx"]>
		  }
		| undefined = undefined
	// The bridge of the last committed run, for [Undo run].
	private last: MacroDocxBridge | undefined = undefined
	private overflow: (() => void) | undefined = undefined
	readonly adapter: MacroHostAdapter

	constructor() {
		this.adapter = {
			kind: "docx",
			docx: this.bridgeHost(),
			init: (caller): MacroRunInit => ({
				host: "docx",
				workbookName: this.hooks.fileName(),
				...(caller === undefined ? {} : { caller }),
				...(this.run === undefined ? {} : { docx: this.run.start })
			}),
			pauseAutosave: () => {
				this.hooks.setAutosavePaused(true)
			},
			resumeAutosave: () => {
				this.hooks.setAutosavePaused(false)
			},
			setChromeInert: inert => {
				this.hooks.setChromeInert(inert)
			},
			focusDocument: () => {
				this.hooks.focusDocument()
			},
			beginGroup: overflow => {
				this.begin(overflow)
			},
			endGroup: action => Promise.resolve(this.end(action)),
			save: () => this.keep(),
			undoRun: () => (this.undoRun() ? Promise.resolve() : Promise.reject(new Error(UNDO_FAILED)))
		}
	}

	// The editor's hooks, connected once it is mounted (nothing runs before).
	connect(hooks: DocxMacroHostHooks): void {
		this.hooks = hooks
	}

	private unsaved(): boolean {
		return this.editor?.sessions.some(session => session.isDirty()) === true
	}

	// [Keep changes]: resolves once the document as the run left it is stored.
	private async keep(): Promise<void> {
		if (!this.unsaved()) {
			return
		}

		// Not stored: none could start, or it failed or was refused.
		if (!(await this.hooks.save())) {
			throw new Error(SAVE_FAILED)
		}
	}

	// The editor runs act on from now on (undefined while none is open).
	attach(editor: PagedEditor | undefined): void {
		if (this.editor === editor) {
			return
		}

		this.editor = editor
		this.last = undefined
	}

	private begin(overflow: () => void): void {
		const editor = this.editor

		this.overflow = overflow
		this.run = undefined

		if (editor === undefined) {
			return
		}

		const bridge = new MacroDocxBridge(editor.body.session)

		const length = bridge.begin()

		this.run = { bridge, editor, start: { length, selection: bridge.selection() } }
	}

	private end(action: "commit" | "rollback"): MacroGroupEnd {
		const run = this.run

		this.run = undefined
		this.overflow = undefined

		if (run === undefined) {
			return "unchanged"
		}

		if (action === "rollback" || run.editor !== this.editor) {
			// Read before the abandon, which drops the changes.
			const lost = action === "commit" && run.bridge.changed

			run.bridge.abandon()

			if (run.bridge.overflowed) {
				return "tooLarge"
			}

			return lost ? "refused" : "unchanged"
		}

		const outcome = run.bridge.end()

		switch (outcome) {
			case "committed":
				this.last = run.bridge

				return "changed"
			case "tooLarge":
				return "tooLarge"
			case "refused":
				log.warn("docx", "the document refused a macro run's changes as a whole")

				return "refused"
			case "unchanged":
				return "unchanged"
		}
	}

	private undoRun(): boolean {
		if (this.last?.undoRun() !== true) {
			return false
		}

		this.last = undefined

		return true
	}

	// The bridge of the run going on, or why there is none.
	private current(): MacroDocxBridge | MacroBridgeRefusal {
		const run = this.run

		if (run === undefined) {
			return macroRefusal("previewOfficeMacroRefusedDocNotEditable")
		}

		return run.editor === this.editor ? run.bridge : macroRefusal("previewOfficeMacroRefusedDocReopened")
	}

	// A write that made the run too large to be one undo step stops it.
	private written<T extends object>(bridge: MacroDocxBridge, result: MacroDocxAnswer<T>): T | MacroBridgeRefusal {
		if (bridge.overflowed) {
			this.overflow?.()
		}

		return answer(result)
	}

	private bridgeHost(): MacroDocxBridgeHost {
		return {
			read: request => {
				const bridge = this.current()

				return bridge instanceof MacroBridgeRefusal ? bridge : answer(bridge.read(request))
			},
			replace: request => {
				const bridge = this.current()

				return bridge instanceof MacroBridgeRefusal ? bridge : this.written(bridge, bridge.replace(request))
			},
			format: request => {
				const bridge = this.current()

				return bridge instanceof MacroBridgeRefusal ? bridge : this.written(bridge, bridge.format(request))
			},
			find: request => {
				const bridge = this.current()

				return bridge instanceof MacroBridgeRefusal ? bridge : answer(bridge.find(request))
			}
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------
// MACROBUTTON triggers

// The procedure a MACROBUTTON's macro name refers to: "Proc", "Module.Proc", or "Project.Module.Proc" of this file's
// project (`projectName`). Undefined for a name of another project (a global template's macro) or one that is not a
// name at all: its macro is not in this file.
export function macroButtonReference(name: string, projectName: string | undefined): MacroTriggerReference | undefined {
	const parts = name.split(".")

	if (parts.some(part => part === "")) {
		return undefined
	}

	switch (parts.length) {
		case 1:
			return { procedure: parts[0] ?? "" }
		case 2:
			return { module: parts[0] ?? "", procedure: parts[1] ?? "" }
		case 3:
			return projectName !== undefined && (parts[0] ?? "").toLowerCase() === projectName.toLowerCase()
				? { module: parts[1] ?? "", procedure: parts[2] ?? "" }
				: undefined
		default:
			return undefined
	}
}

export interface DocxMacroButtonPress {
	// The macro name the field names, as written.
	readonly name: string
	// The field as rendered at the press, for the hidden or transparent check.
	readonly shape: MacroTriggerShape
}

// The MACROBUTTON field a double click hit, or undefined when the press is anything else. `page` is the pressed
// page's size (page coordinates).
export function docxMacroButtonPress(
	editor: PagedEditor,
	press: DocxObjectPress,
	page: { readonly width: number; readonly height: number } | undefined
): DocxMacroButtonPress | undefined {
	const { hit } = press

	if (press.clicks < 2 || hit.kind !== "field" || hit.part !== undefined || hit.story !== editor.activeStory) {
		return undefined
	}

	const node = editor.state.doc.nodeAt(hit.pos)

	if (node?.type !== docxSchema.nodes.field) {
		return undefined
	}

	const instruction: unknown = node.attrs["instruction"]
	const result: unknown = node.attrs["result"]

	if (typeof instruction !== "string" || typeof result !== "string") {
		return undefined
	}

	const name = macroButtonName(instruction)

	if (name === undefined) {
		return undefined
	}

	const box = hit.box
	const $pos = editor.state.doc.resolve(hit.pos)
	let paragraph: typeof node | undefined

	for (let depth = $pos.depth; depth > 0 && paragraph === undefined; depth--) {
		const ancestor = $pos.node(depth)

		if (ancestor.type === docxSchema.nodes.paragraph) {
			paragraph = ancestor
		}
	}

	// The field as drawn: its styles, the paragraph's and the direct formatting resolved. Outside a paragraph it
	// counts as hidden.
	const formats = editor.session.formats
	const format = paragraph === undefined ? undefined : formats.paragraph(paragraph)
	const run = format === undefined ? undefined : formats.resolvedRun(format, node.marks)
	const hidden = run === undefined || macroButtonHidden(run)

	return {
		name,
		shape: {
			hidden,
			x: box?.x ?? Number.NaN,
			y: box?.y ?? Number.NaN,
			width: box?.width ?? Number.NaN,
			height: box?.height ?? Number.NaN,
			area: { x: 0, y: 0, width: page?.width ?? Number.NaN, height: page?.height ?? Number.NaN },
			fillAlpha: undefined,
			lineAlpha: undefined,
			// What the field shows is all a reader sees of the button: some of it, in a colour that stands out.
			visibleText:
				run !== undefined &&
				/\S/u.test(shownFieldText(result, instruction)) &&
				box !== undefined &&
				macroButtonTextShown(
					run,
					docxTextBackdrop(editor, press.page, box.x + box.width / 2, box.y + box.height / 2, hit.story),
					MACRO_TRIGGER_MIN_ALPHA
				),
			picture: false
		}
	}
}

export interface DocxMacroDrawingPress {
	// The LibreOffice Basic procedure the drawing's binding names.
	readonly reference: MacroTriggerReference
	// The drawing's name, the run's caller.
	readonly name: string
	readonly shape: MacroTriggerShape
}

// The bound drawing a click hit (an OpenDocument text's shape or push button), or undefined when the press is anything
// else: a double click's second press, or a drawing whose binding names no Basic procedure of the document. `page` is
// the pressed page's size (page coordinates).
export function docxMacroDrawingPress(
	editor: PagedEditor,
	press: DocxObjectPress,
	page: { readonly width: number; readonly height: number } | undefined
): DocxMacroDrawingPress | undefined {
	if (press.clicks !== 1) {
		return undefined
	}

	const drawing = docxMacroDrawing(editor, press.hit, MACRO_TRIGGER_MIN_ALPHA)
	const target = drawing === undefined ? undefined : basicTriggerTarget(drawing.target)

	if (drawing === undefined || target === undefined) {
		return undefined
	}

	const box = press.hit.box

	return {
		reference: { library: target.library, module: target.module, procedure: target.procedure },
		name: drawing.name,
		shape: {
			hidden: drawing.hidden,
			x: box?.x ?? Number.NaN,
			y: box?.y ?? Number.NaN,
			width: box?.width ?? Number.NaN,
			height: box?.height ?? Number.NaN,
			area: { x: 0, y: 0, width: page?.width ?? Number.NaN, height: page?.height ?? Number.NaN },
			fillAlpha: drawing.fillAlpha,
			lineAlpha: drawing.lineAlpha,
			visibleText: drawing.visibleText,
			picture: drawing.picture
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Reading the document for its inspection

// The bytes an inspection reads, without copying where they already sit in an ArrayBuffer of their own.
function inspectable(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	return bytes.buffer instanceof ArrayBuffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : Uint8Array.from(bytes)
}

// The file a Word document's macros are read from: its bytes, or a copy taken where they are held (a
// password-protected file's decrypted package, kept off the page until a project is known to be in it).
export type DocxMacroBytes = Uint8Array | (() => Promise<Uint8Array>) | null

// A document whose macros are not its package's: an OpenDocument text file, opened through its translation, keeps its
// LibreOffice Basic project in the file itself. `present`: the file's reader found Basic or script libraries;
// `bytes`: the file (a password-encrypted one's plain package) they are read from.
export interface DocxMacroProject {
	readonly host: MacroProjectHost
	readonly present: boolean
	readonly bytes: DocxMacroBytes
}

// What useMacroDocument reads a Word document's macros from: nothing until the document's reader said whether it holds a
// project (a file without one is never handed to a worker), then the file as stored now: the bytes last saved, or the
// ones opened.
export class DocxMacroSource {
	private known: boolean | undefined = undefined
	private readonly waiting: ((macros: boolean) => void)[] = []
	private readonly opened: DocxMacroBytes
	private stored: Uint8Array | null = null

	constructor(opened: DocxMacroBytes) {
		this.opened = opened
	}

	// The reader's fact: whether the file holds a VBA project. The first answer counts.
	facts(macros: boolean): void {
		if (this.known !== undefined) {
			return
		}

		this.known = macros

		for (const resolve of this.waiting.splice(0)) {
			resolve(macros)
		}
	}

	// The plain package a save wrote, before it goes to the upload (which takes its buffer): a copy is taken now, kept
	// once the save went through (the returned commit). Only for a file with a project: one without is never read.
	saving(bytes: Uint8Array): () => void {
		if (this.known !== true) {
			return () => undefined
		}

		const copy = bytes.slice()

		return () => {
			this.stored = copy
		}
	}

	// A copy taken for the read (a password-protected file's package) is the read's own: its buffer is handed to the
	// inspection instead of copied again. The bytes opened and the bytes stored are kept, so they are copied.
	readonly read = async (): Promise<{ readonly input: Uint8Array<ArrayBuffer>; readonly transfer?: true } | null> => {
		const macros = this.known ?? (await new Promise<boolean>(resolve => this.waiting.push(resolve)))

		if (!macros) {
			return null
		}

		if (this.stored !== null) {
			return { input: inspectable(this.stored) }
		}

		const opened = this.opened

		if (typeof opened !== "function") {
			return opened === null ? null : { input: inspectable(opened) }
		}

		const taken = await opened().catch((e: unknown) => {
			log.warn("macros", "the document's package could not be read for its macros", e)

			return null
		})

		return taken === null ? null : { input: inspectable(taken), transfer: true }
	}
}
