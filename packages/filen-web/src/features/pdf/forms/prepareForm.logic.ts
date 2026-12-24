import { CircleDotIcon, ListIcon, SquareCheckIcon, SquareChevronDownIcon, TextCursorInputIcon, type LucideIcon } from "lucide-react"
import type { PdfAnnotationInfo, PdfRect } from "@filen/office/core/pdfedit/annotations"
import type { PdfDesignFieldKind, PdfWidgetSummary, PdfWidgetType } from "@filen/office/core/pdfedit"
import { normalizeRect } from "@filen/office/core/pdfedit/annotations"
import type { PdfEditSnapshot } from "@filen/office/react/pdfedit"
import type { PageSpace } from "@/features/pdf/annotations/pageSpace.logic"
import { pdfToolState, type PdfToolState } from "@/features/pdf/tools/toolState"
import type { PreviewKey } from "@/lib/i18n"

// Prepare form: the field kind being placed, the field selected (one across the pages), and how the editor's widgets
// read as the select tool's rects in page space.

export interface PrepareFormSelection {
	readonly page: number
	// The widget's object number.
	readonly id: number
}

export interface PrepareFormState {
	// The kind a press on the page places; null: a press selects.
	readonly kind: PdfDesignFieldKind | null
	readonly selected: PrepareFormSelection | null
}

export const PREPARE_FORM_IDLE: PrepareFormState = { kind: null, selected: null }

export interface PrepareFormStore extends PdfToolState<PrepareFormState> {
	// Each page's box in page space, as its overlay last showed it (the keys' placement and nudges stay inside it).
	readonly boxes: Map<number, PdfRect>
	// The selected widget's rect in page space and whether it may change, as its overlay last showed it.
	readonly shown: Map<number, PdfAnnotationInfo>
}

const stores = new WeakMap<object, PrepareFormStore>()

// The tool's state for one editor (keyed by its swap).
export function prepareFormStore(owner: object): PrepareFormStore {
	let store = stores.get(owner)

	if (store === undefined) {
		store = { ...pdfToolState(PREPARE_FORM_IDLE), boxes: new Map(), shown: new Map() }
		stores.set(owner, store)
	}

	return store
}

export interface PrepareFieldKind {
	readonly kind: PdfDesignFieldKind
	readonly labelKey: PreviewKey
	readonly icon: LucideIcon
}

export const PREPARE_FIELD_KINDS: readonly PrepareFieldKind[] = [
	{ kind: "text", labelKey: "previewPdfFormDesignText", icon: TextCursorInputIcon },
	{ kind: "checkbox", labelKey: "previewPdfFormDesignCheckbox", icon: SquareCheckIcon },
	{ kind: "radio", labelKey: "previewPdfFormDesignRadio", icon: CircleDotIcon },
	{ kind: "combobox", labelKey: "previewPdfFormDesignDropdown", icon: SquareChevronDownIcon },
	{ kind: "listbox", labelKey: "previewPdfFormDesignList", icon: ListIcon }
]

// The name of a widget's kind as the properties pane heads it.
export const WIDGET_KIND_LABELS: Readonly<Record<PdfWidgetType, PreviewKey>> = {
	text: "previewPdfFormDesignText",
	checkbox: "previewPdfFormDesignCheckbox",
	radio: "previewPdfFormDesignRadio",
	combobox: "previewPdfFormDesignDropdown",
	listbox: "previewPdfFormDesignList",
	button: "previewPdfFormDesignButton",
	signature: "previewPdfFormDesignSignature"
}

// A widget's rect (the page's bottom-left user space) in page space.
export function widgetPageRect(space: PageSpace, rect: PdfWidgetSummary["rect"]): PdfRect {
	const [ax, ay] = space.fromUser(rect[0], rect[1])
	const [bx, by] = space.fromUser(rect[2], rect[3])

	return normalizeRect([ax, ay, bx, by])
}

// The form holds XFA: its fields are shown but never changed (the editor refuses it, the XFA would no longer describe
// them).
export function formHoldsXfa(snapshot: PdfEditSnapshot | null): boolean {
	return snapshot !== null && snapshot.state.form.xfa !== "none"
}

// Leaves the properties pane's box being edited (the pane marks its form data-pdf-field-properties), which commits its
// text. A press on the page calls it before it changes the selection: that takes the box away before the browser would
// move the focus off it.
export function leaveFieldProperties(document: Document): void {
	const focused = document.activeElement

	if (
		(focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement) &&
		focused.closest("[data-pdf-field-properties]") !== null
	)
		focused.blur()
}

// A widget as the select tool reads it: moved and resized by its rect, unless a signature locks its field or the whole
// form is locked.
export function widgetInfo(space: PageSpace, widget: PdfWidgetSummary, formLocked = false): PdfAnnotationInfo {
	return {
		page: widget.page,
		id: widget.id,
		type: "Widget",
		rect: widgetPageRect(space, widget.rect),
		color: null,
		interiorColor: null,
		opacity: 1,
		width: 0,
		author: "",
		created: null,
		modified: null,
		text: "",
		replyTo: null,
		geometry: "rect",
		locked: widget.locked || formLocked
	}
}

// The widgets Prepare form shows: every one a viewer draws.
export function designWidgets(widgets: readonly PdfWidgetSummary[] | null): PdfWidgetSummary[] {
	return widgets === null ? [] : widgets.filter(widget => !widget.hidden)
}

// The selected widget among a page's, or null.
export function selectedWidget(
	widgets: readonly PdfWidgetSummary[] | undefined,
	selection: PrepareFormSelection | null
): PdfWidgetSummary | null {
	if (selection === null || widgets === undefined) return null

	return widgets.find(widget => widget.page === selection.page && widget.id === selection.id) ?? null
}

// The partial name of a field (its last part), as the properties pane edits it.
export function partialName(field: string): string {
	const dot = field.lastIndexOf(".")

	return dot === -1 ? field : field.slice(dot + 1)
}

// Options as the pane's text box shows them: one label a line.
export function optionLines(widget: PdfWidgetSummary): string {
	return widget.options.map(option => option.label).join("\n")
}
