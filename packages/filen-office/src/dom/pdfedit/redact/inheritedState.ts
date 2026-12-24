import type * as Mupdf from "mupdf"
import { contentOperations, writeOperation, type PdfOperand, type PdfOperation } from "../../../core/pdfedit/contentStream"
import { joinLines, numbers, pageContent, streamBytes } from "./content"

// How text and lines are drawn, which a form starts with as it is where the form is drawn. MuPDF 1.28.6 redacts a form as
// though it started with the initial state, and writes a value set last only where something it knows to use it follows:
// text settings before a string, line settings before a stroked path. Not before a form: one drawn after an "0 Tr" would
// stay invisible. So a form is given what it is drawn with before the redaction (singleGlyphs.ts), and the initial state
// after it (startFormsInitial). Nor are line settings written before outlined text, or where a graphics state set another
// value in between: there they are set by a graphics state of their own, which MuPDF keeps (lineStateDict).

// By operator, those set so far.
export type DrawnState = ReadonlyMap<string, readonly PdfOperand[]>
// The line settings in effect once MuPDF has written the content anew; null for one not known.
export type WrittenLines = ReadonlyMap<string, readonly PdfOperand[] | null>

const number = (value: number): PdfOperand => ({ kind: "number", value })

const INITIAL: DrawnState = new Map<string, readonly PdfOperand[]>([
	["TL", [number(0)]],
	["Tc", [number(0)]],
	["Tw", [number(0)]],
	["Tz", [number(100)]],
	["Ts", [number(0)]],
	["Tr", [number(0)]],
	["w", [number(1)]],
	["J", [number(0)]],
	["j", [number(0)]],
	["M", [number(10)]],
	["d", [{ kind: "array", items: [] }, number(0)]]
])
// The entries of a graphics state that set the same.
const LINE_ENTRIES: ReadonlyMap<string, string> = new Map([
	["LW", "w"],
	["LC", "J"],
	["LJ", "j"],
	["ML", "M"],
	["D", "d"]
])
// MuPDF writes no string that takes the leading from before it.
const LEADING = "TL"

export const INITIAL_STATE: DrawnState = new Map()

export function stateValue(state: DrawnState, operator: "TL" | "Tr" | "Ts" | "Tz"): number {
	const [value] = state.get(operator) ?? INITIAL.get(operator) ?? []

	return value?.kind === "number" ? value.value : 0
}

// The state after an operation.
export function drawnState(state: DrawnState, { operator, operands }: PdfOperation): DrawnState {
	const [a = 0, b = 0] = numbers(operands)

	if (operator === "TD") return new Map(state).set(LEADING, [number(-b)])
	if (operator === '"') return new Map(state).set("Tw", [number(a)]).set("Tc", [number(b)])

	const initial = INITIAL.get(operator)

	return initial?.length === operands.length && initial.every(({ kind }, index) => kind === operands[index]?.kind)
		? new Map(state).set(operator, operands)
		: state
}

// How a graphics state has lines drawn, by operator: nothing where there is none, or it sets none of it.
export function linesOf(set: Mupdf.PDFObject): DrawnState {
	const drawn = new Map<string, readonly PdfOperand[]>()

	if (!set.isDictionary()) return drawn

	for (const [entry, operator] of LINE_ENTRIES) {
		const value = set.get(entry)

		if (operator !== "d") {
			if (value.isNumber()) drawn.set(operator, [number(value.asNumber())])
		} else if (value.isArray() && value.get(0).isArray()) {
			const items: PdfOperand[] = []

			value.get(0).forEach(item => items.push(number(item.asNumber())))
			drawn.set(operator, [{ kind: "array", items }, number(value.get(1).asNumber())])
		}
	}

	return drawn
}

// To the precision MuPDF keeps: a number read from a graphics state is a float, one read from the content is not.
function sameOperands(left: readonly PdfOperand[], right: readonly PdfOperand[]): boolean {
	return (
		left === right ||
		(left.length === right.length &&
			left.every((operand, index) => {
				const other = right[index]

				if (operand.kind === "array") return other?.kind === "array" && sameOperands(operand.items, other.items)

				return operand.kind === "number" && other?.kind === "number" && Math.fround(operand.value) === Math.fround(other.value)
			}))
	)
}

// The operators of the line settings that are not, or may not be, written as `state` has them.
export function unwrittenLines(state: DrawnState, written: WrittenLines): string[] {
	const unlike: string[] = []

	for (const operator of LINE_ENTRIES.values()) {
		const initial = INITIAL.get(operator) ?? []
		const now = written.get(operator)

		if (now === null || !sameOperands(state.get(operator) ?? initial, now ?? initial)) unlike.push(operator)
	}

	return unlike
}

// The line settings of `state`, all of them.
export function lineSettings(state: DrawnState): DrawnState {
	return new Map([...LINE_ENTRIES.values()].map(operator => [operator, state.get(operator) ?? INITIAL.get(operator) ?? []]))
}

// A graphics state that sets them.
export function lineStateDict(document: Mupdf.PDFDocument, settings: DrawnState): Mupdf.PDFObject {
	const dict = document.newDictionary()
	const plain = (operand: PdfOperand | undefined): number => (operand?.kind === "number" ? operand.value : 0)

	for (const [entry, operator] of LINE_ENTRIES) {
		const [value, phase] = settings.get(operator) ?? []

		dict.put(entry, value?.kind === "array" ? [value.items.map(plain), plain(phase)] : plain(value))
	}

	return dict
}

// Also of a value that cannot be written.
function isInitial(operator: string, [value]: readonly PdfOperand[]): boolean {
	const [initial] = INITIAL.get(operator) ?? []

	if (value?.kind === "array") return value.items.length === 0

	return value?.kind !== "number" || !Number.isFinite(value.value) || (initial?.kind === "number" && value.value === initial.value)
}

// The operations that set the initial state to `state`.
export function writeState(state: DrawnState): Uint8Array[] {
	return [...state]
		.filter(([operator, operands]) => !isInitial(operator, operands))
		.map(([operator, operands]) => writeOperation(operator, operands))
}

// The operations that set `state`, or any (null), to the initial one.
function writeInitial(state: DrawnState | null): Uint8Array[] {
	return [...INITIAL]
		.filter(([operator, initial]) => operator !== LEADING && (state === null || !isInitial(operator, state.get(operator) ?? initial)))
		.map(([operator, initial]) => writeOperation(operator, initial))
}

const isForm = (object: Mupdf.PDFObject): boolean => object.isStream() && object.get("Subtype").asName() === "Form"

// `from`: the state the content is drawn in.
function startInitial(bytes: Uint8Array, resources: Mupdf.PDFObject, from: DrawnState): void {
	const forms = resources.get("XObject")
	const lines = new Map<string, DrawnState>()
	const saved: DrawnState[] = []
	let holds = false
	let state = from

	forms.forEach(object => {
		holds ||= isForm(object)
	})

	if (!holds) return

	for (const operation of contentOperations(bytes)) {
		const { operator, operands } = operation
		const [name] = operands

		if (operator === "q") saved.push(state)
		else if (operator === "Q") state = saved.pop() ?? state
		else if (operator === "Do") {
			const form = name?.kind === "name" ? forms.get(name.value) : null

			if (form !== null && isForm(form)) startFormInitial(form, state)
		} else if (operator === "gs" && name?.kind === "name") {
			const set = lines.get(name.value) ?? linesOf(resources.get("ExtGState", name.value))

			lines.set(name.value, set)

			if (set.size > 0) state = new Map([...state, ...set])
		} else state = drawnState(state, operation)
	}
}

// Has a redacted form start with the initial state where `from` is another or not known (null), and the forms it draws.
// They are the page's own, one for each draw.
export function startFormInitial(form: Mupdf.PDFObject, from: DrawnState | null): void {
	const bytes = streamBytes(form)
	const reset = writeInitial(from)

	startInitial(bytes, form.get("Resources"), INITIAL_STATE)

	if (reset.length > 0) form.writeStream(joinLines([...reset, bytes]))
}

// Does so with the forms of a redacted page.
export function startFormsInitial(page: Mupdf.PDFObject): void {
	const resources = page.getInheritable("Resources")

	if (resources.isDictionary()) startInitial(pageContent(page), resources, INITIAL_STATE)
}
