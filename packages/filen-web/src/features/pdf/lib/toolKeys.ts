import { isCharacterChord, parseCombo, type Chord } from "@filen/shared/keymap"
import type { ActionDef, ShortcutDescriptionKey } from "@/lib/keymap/registry"

// The rule for the PDF tools' single-letter keys, apart from the keymap (lib/keymap.ts collects every tool's actions
// from tools/index.ts, and the tool modules build theirs with pdfToolAction here: no import cycle).

// Where a tool's single-letter key works: on the page surface only, never while typing in a field (a form field, a
// text box being edited, the page number), so the letter is typed there.
export const PDF_PAGE_HINT = "settings:keyboardHintPdfPage" satisfies ShortcutDescriptionKey

// The viewer's single letters, which the editor keeps (next and previous page, full screen): no tool may take them.
export const PDF_VIEWER_LETTERS: ReadonlySet<string> = new Set(["n", "p", "f"])

// A tool's key in the pdfEditor section. A tool's letter (V select, T text box, …) is a bare a–z key, matched only on
// the page surface (pdfToolLetterAllowed).
export function pdfToolAction(id: string, defaultCombo: string, descriptionKey: ShortcutDescriptionKey): ActionDef {
	return { id, defaultCombo, scope: "editor", section: "pdfEditor", descriptionKey, hintKey: PDF_PAGE_HINT }
}

// A tool letter as the rule allows it: one key a–z without modifiers, none of the viewer's.
export function isPdfToolLetter(chord: Chord): boolean {
	return (
		!chord.mod &&
		!chord.meta &&
		!chord.ctrl &&
		!chord.alt &&
		!chord.shift &&
		/^[a-z]$/.test(chord.key) &&
		!PDF_VIEWER_LETTERS.has(chord.key)
	)
}

// Whether a tool's actions keep the rule: each character key in its combos (on every platform) is an allowed tool
// letter and the action says it works on the page only.
export function pdfToolKeysValid(def: ActionDef): boolean {
	const combos = [def.defaultCombo, ...(def.platformDefaults ?? []).map(variant => variant.combo)]
	const chords = combos.flatMap(combo => parseCombo(combo)).filter(isCharacterChord)

	return chords.length === 0 || (chords.every(isPdfToolLetter) && def.hintKey === PDF_PAGE_HINT)
}

const PDF_FIELD_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]'

// Whether `target` is a field or inside one (input, textarea, select, contenteditable, an ARIA textbox or combobox):
// a form field on the page, a tool's editor, the page number.
export function inPdfField(target: EventTarget | null): boolean {
	return target !== null && target instanceof Element && target.closest(PDF_FIELD_SELECTOR) !== null
}

// A keydown that types into a field: in one, without Ctrl, Cmd or Alt (Shift types too). Neither the viewer's keys
// (N, P, F) nor a tool's act on it.
export function typesInPdfField(event: {
	readonly target: EventTarget | null
	readonly ctrlKey: boolean
	readonly metaKey: boolean
	readonly altKey: boolean
}): boolean {
	return !event.ctrlKey && !event.metaKey && !event.altKey && inPdfField(event.target)
}

// Whether a keydown with focus on `target` may run a tool letter: pressed on the page surface, not in a field there.
export function pdfToolLetterAllowed(target: EventTarget | null, surface: Element): boolean {
	return target instanceof Element && surface.contains(target) && !inPdfField(target)
}

// What answers Enter, Space, Delete and the arrows itself: a button or link, the ARIA controls the components render, a
// list's or tree's items (the pages rail, the outline).
const PDF_CONTROL_SELECTOR =
	'button, a[href], [role="button"], [role="link"], [role="switch"], [role="checkbox"], [role="radio"], [role="slider"], [role="tab"], [role="option"], [role="listbox"], [role="treeitem"], [role="tree"]'

// Whether `target` is a control beside the pages (a tool's bar or panel, the rail, the outline) or inside one. Those on
// a page (a form field's outline, an annotation) belong to the tool there.
export function inPdfPanelControl(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest("[data-page]") === null && target.closest(PDF_CONTROL_SELECTOR) !== null
}

// Whether `target` is a field of a tool's bar or panel in `surface`: not one on a page, in a pane (onRibbonEscape
// answers its Escape) or with its list open, which take their own Escape.
export function inPdfPanelField(target: EventTarget | null, surface: Element): boolean {
	return (
		target instanceof Element &&
		surface.contains(target) &&
		inPdfField(target) &&
		target.getAttribute("aria-expanded") !== "true" &&
		target.closest("[data-page], [data-office-pane]") === null
	)
}

// Gives the pages in `surface` the focus: the viewer's keys act there.
export function focusPdfPages(surface: Element): void {
	surface.querySelector<HTMLElement>(".fo-pdf-scroller")?.focus({ preventScroll: true })
}
