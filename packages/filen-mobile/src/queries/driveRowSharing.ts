import { UniffiEnum } from "uniffi-bindgen-react-native"
import type { DriveItem } from "@/types"

export const DRIVE_ITEMS_QUERY_KEY = "useDriveItemsQuery"

const uniffiTypeNameSymbol = Symbol.for("typeName")

type Words = Uint8Array | Uint32Array

function wordsEqual(a: Words, b: Words): boolean {
	if (a.length !== b.length) {
		return false
	}

	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) {
			return false
		}
	}

	return true
}

// A content hash is a 32 byte buffer: by word, a quarter of the steps.
function wordsOf(value: ArrayBuffer | ArrayBufferView): Words {
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
	}

	return value.byteLength % 4 === 0 ? new Uint32Array(value) : new Uint8Array(value)
}

function isBinary(value: object): value is ArrayBuffer | ArrayBufferView {
	return value instanceof ArrayBuffer || ArrayBuffer.isView(value)
}

// Whether two values hold the same content. A key holding undefined counts as a missing one (the store drops it), and
// whatever this doesn't know counts as different: a false match would swallow a rename, a colour or a favourite.
function contentEquals(a: unknown, b: unknown): boolean {
	if (a === b) {
		return true
	}

	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
		return false
	}

	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) {
			return false
		}

		for (let i = 0; i < a.length; i++) {
			if (!contentEquals(a[i], b[i])) {
				return false
			}
		}

		return true
	}

	// By type name and tag, not by class: a restored enum has the base prototype only.
	if (a instanceof UniffiEnum) {
		if (!(b instanceof UniffiEnum)) {
			return false
		}

		const enumA = a as unknown as Record<string | symbol, unknown>
		const enumB = b as unknown as Record<string | symbol, unknown>

		return (
			enumA[uniffiTypeNameSymbol] === enumB[uniffiTypeNameSymbol] &&
			enumA["tag"] === enumB["tag"] &&
			contentEquals(enumA["inner"], enumB["inner"])
		)
	}

	if (a.constructor !== b.constructor) {
		return false
	}

	if (a.constructor !== Object) {
		return isBinary(a) && isBinary(b) && wordsEqual(wordsOf(a), wordsOf(b))
	}

	const objectA = a as Record<string, unknown>
	const objectB = b as Record<string, unknown>
	const keysA = Object.keys(objectA)
	let defined = 0

	for (let i = 0; i < keysA.length; i++) {
		const key = keysA[i] as string
		const valueA = objectA[key]
		const valueB = objectB[key]

		if (valueA !== undefined) {
			defined++
		}

		// Most fields are primitives, a call for each would double the cost of a row.
		if (valueA !== valueB && (typeof valueA !== "object" || !contentEquals(valueA, valueB))) {
			return false
		}
	}

	// All of a's fields are b's, so only one b has on top can still differ.
	const keysB = Object.keys(objectB)

	for (let i = 0; keysB.length > defined && i < keysB.length; i++) {
		const key = keysB[i] as string

		if (objectB[key] !== undefined && objectA[key] === undefined) {
			return false
		}
	}

	return true
}

function isSameItem(a: DriveItem, b: DriveItem): boolean {
	return a.type === b.type && a.data.uuid === b.data.uuid
}

/**
 * `next` with every row that holds the same content as the held row of the same item replaced by that row, or `held`
 * itself when nothing changed. TanStack's own structural sharing never matches SDK rows (they hold enum instances and
 * buffers) and pairs rows by index, so it replaced every row of a no-op read, and every row after a removed one.
 *
 * With `ignoreOrder`, another order of the same rows is no change either. `onKept` gets each held row and the equal one
 * it replaced.
 */
export function shareDriveRows(
	held: DriveItem[],
	next: DriveItem[],
	options?: {
		ignoreOrder?: boolean
		onKept?: (row: DriveItem, dropped: DriveItem) => void
	}
): DriveItem[] {
	if (held === next) {
		return held
	}

	let shared: DriveItem[] | undefined = undefined
	// The held row expected next, and the ones passed over to get there.
	let cursor = 0
	const skipped: DriveItem[] = []
	// Built only once a row is neither at the cursor nor, by reference, after it: a local patch hardly gets here. An
	// item listed more than once (Shared with others, per receiver) maps to null, and its incoming row stays.
	let unplaced: Map<string, DriveItem | null> | undefined = undefined
	let allKept = true

	for (let i = 0; i < next.length; i++) {
		const row = next[i]

		if (row === undefined) {
			continue
		}

		let match: DriveItem | null | undefined = undefined

		if (unplaced === undefined) {
			const expected = held[cursor]

			if (row === expected) {
				cursor++

				continue
			}

			if (expected !== undefined && isSameItem(expected, row)) {
				match = expected
				cursor++
			} else {
				const at = held.indexOf(row, cursor + 1)

				if (at !== -1) {
					for (; cursor < at; cursor++) {
						skipped.push(held[cursor] as DriveItem)
					}

					cursor++

					continue
				}

				unplaced = new Map()

				for (const rows of [skipped, held.slice(cursor)]) {
					for (const candidate of rows) {
						unplaced.set(candidate.data.uuid, unplaced.has(candidate.data.uuid) ? null : candidate)
					}
				}
			}
		}

		match ??= unplaced?.get(row.data.uuid)

		if (match === row) {
			continue
		}

		if (!match || !contentEquals(match, row)) {
			allKept = false

			continue
		}

		shared ??= next.slice()
		shared[i] = match

		options?.onKept?.(match, row)
	}

	const rows = shared ?? next

	if (!allKept || held.length !== next.length) {
		return rows
	}

	if (skipped.length === 0 && unplaced === undefined) {
		return held
	}

	// The same rows in another order, unless one of them is there twice.
	return options?.ignoreOrder === true && new Set(rows).size === held.length ? held : rows
}

function shareListing(held: unknown, next: unknown, ignoreOrder: boolean): unknown {
	return Array.isArray(held) && Array.isArray(next) ? shareDriveRows(held, next, { ignoreOrder }) : next
}

// The `structuralSharing` of the drive listing queries.
export function shareDriveListing(held: unknown, next: unknown): unknown {
	return shareListing(held, next, false)
}

// Photos comes from the SDK's recursive walk, whose order is random, and its screen sorts it by capture date.
export function sharePhotosListing(held: unknown, next: unknown): unknown {
	return shareListing(held, next, true)
}
