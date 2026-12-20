import { Selection } from "prosemirror-state"
import { Step } from "prosemirror-transform"

// Registers the editor's step and selection JSON ids once per realm. prosemirror keeps its id tables for as long as
// its own module lives and throws on a second registration, so a module of ours evaluated again in the same realm
// (a dev hot update, a test that resets its modules) would throw at load. The ids claimed are kept on the realm,
// keyed by the base class whose table they are in: a re-evaluated module's class with the same name keeps the first
// registration, and a different class claiming a taken id still throws. prosemirror reads a registered class only in
// fromJSON, which nothing here calls, so the first class standing for the id is harmless.

const CLAIMED = Symbol.for("@filen/office/prosemirror-json-ids")

function claimedIds(base: object): Map<string, string> {
	const held: unknown = Reflect.get(globalThis, CLAIMED)
	const tables = held instanceof WeakMap ? (held as WeakMap<object, Map<string, string>>) : new WeakMap<object, Map<string, string>>()

	if (tables !== held) {
		Reflect.set(globalThis, CLAIMED, tables)
	}

	let ids = tables.get(base)

	if (ids === undefined) {
		ids = new Map()
		tables.set(base, ids)
	}

	return ids
}

// True when the id is new to the base class's table; false when the same-named class claimed it before.
function claim(base: object, id: string, name: string): boolean {
	const ids = claimedIds(base)
	const owner = ids.get(id)

	if (owner === undefined) {
		ids.set(id, name)

		return true
	}

	if (owner !== name) {
		throw new RangeError(`JSON ID ${id} is already used by ${owner}`)
	}

	return false
}

export function registerStep(id: string, stepClass: Parameters<typeof Step.jsonID>[1] & { readonly name: string }): void {
	if (claim(Step, id, stepClass.name)) {
		Step.jsonID(id, stepClass)
	}
}

export function registerSelection(id: string, selectionClass: Parameters<typeof Selection.jsonID>[1] & { readonly name: string }): void {
	if (claim(Selection, id, selectionClass.name)) {
		Selection.jsonID(id, selectionClass)
	}
}
