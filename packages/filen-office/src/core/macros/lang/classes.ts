import { MACRO_LEDGER_COSTS } from "../limits"
import { bindArgs, longArg, required, scalarOf, TextBuilder } from "./builtins/convert"
import { MACRO_REGEXP_CLASSES } from "./builtins/regexp"
import { lowerCaseTable } from "./coerce"
import { raise, terminate } from "./errors"
import { objectCost, stringCost } from "./ledger"
import {
	booleanValue,
	EMPTY,
	type MacroArgNames,
	type MacroArray,
	type MacroEnumerator,
	type MacroNativeContext,
	type MacroNativeObject,
	type MacroNativeResult,
	type MacroSlotValue,
	type MacroUdtValue,
	type MacroValue,
	NOTHING,
	NULL,
	numberValue
} from "./variant"
import type { MacroClassFactory } from "./vm"

// The library classes a macro may create: VBA's Collection and an in-sandbox
// Scripting.Dictionary. Both are pure data. `New` reaches them through the VM's class table (MACRO_LIBRARY_CLASSES),
// CreateObject through the same table (builtins/objects.ts); everything else is refused there.
//
// Rules:
// - Member names arrive lower-case and are matched with a switch; keys live in JS Maps, never as property keys of a
//   plain object, so a key or member named `constructor`, `__proto__`, `prototype` or `toString` is ordinary data.
// - Every entry is charged to the heap ledger (one object entry) before it is stored, and so is a folded copy of a
//   text key; bytes() and visit() report what an object holds to the ledger's recount.
// - A stored value is a copy for arrays and Types (VBA passes them ByVal), and Item and Items hand out copies of
//   them, so a container never aliases a variable and a store through an item never changes it.
// - Containers hold their values like variables do (retain on store, release on removal), so removing the last
//   reference to a class instance from a container runs its Class_Terminate at the next statement boundary.
// - Work linear in a key or in the container (folding, a positional removal, Keys and Items) is charged to the
//   instruction budget before it is done.

// Nesting of arrays and Types a stored copy follows (each level is a copy, so real code stays far below).
const COPY_DEPTH = 64

// Scripting.Dictionary's error for a key it does not hold (Remove, Key).
const ELEMENT_NOT_FOUND = 32_811

// A value as a container stores it: arrays and Types are copied (charged first), everything else is shared.
function storedCopy(ctx: MacroNativeContext, value: MacroValue, depth = 0): MacroValue {
	if (value.type !== "array" && value.type !== "udt") {
		return value
	}

	if (depth > COPY_DEPTH) {
		return raise(7)
	}

	if (value.type === "udt") {
		ctx.ledger.charge(objectCost(value.fields.length))

		const fields = value.fields.map(field => storedCopy(ctx, slotValue(field), depth + 1))
		const copy: MacroUdtValue = { type: "udt", udt: value.udt, fields, mark: 0 }

		return copy
	}

	const count = value.data.length

	ctx.allocArray(count)
	ctx.chargeSteps(count)

	const data = new Array<MacroSlotValue>(count)

	for (let i = 0; i < count; i++) {
		data[i] = storedCopy(ctx, slotValue(value.data[i]), depth + 1)
	}

	const copy: MacroArray = {
		type: "array",
		element: value.element,
		dims: value.dims.map(d => [d[0], d[1]] as const),
		data,
		fixed: false,
		mark: 0
	}

	return copy
}

// A stored value as Item (and Items) hand it out: VBA returns a copy of an array or a Type, so `c(1)(0) = 5` changes
// a temporary and never the stored value.
function handedOut(ctx: MacroNativeContext, value: MacroValue): MacroValue {
	return value.type === "array" || value.type === "udt" ? storedCopy(ctx, value) : value
}

// An element of an array or a field of a Type as a value (a reference or an enumerator there is a VM bug).
function slotValue(slot: MacroSlotValue | undefined): MacroValue {
	if (slot === undefined || slot.type === "ref" || slot.type === "enumerator") {
		return terminate("internal", "Invalid slot read")
	}

	return slot
}

// text folded to lower case with the table Option Compare Text uses (coerce.ts), so keys match as StrComp does. The
// text itself when folding changes nothing; otherwise a fresh string, charged before it is built (callers that keep
// it do not charge it again).
function foldKey(ctx: MacroNativeContext, text: string): string {
	const length = text.length

	ctx.chargeSteps(length)

	const table = lowerCaseTable()
	let at = 0

	while (at < length) {
		const code = text.charCodeAt(at)

		if ((table[code] ?? code) !== code) {
			break
		}

		at++
	}

	if (at === length) {
		return text
	}

	ctx.allocString(length)

	const builder = new TextBuilder()

	builder.range(text, 0, at)

	for (let i = at; i < length; i++) {
		const code = text.charCodeAt(i)

		builder.code(table[code] ?? code)
	}

	return builder.finish()
}

// No arguments allowed (a property without parameters).
function noArgs(args: readonly MacroValue[]): void {
	if (args.length > 0) {
		raise(450)
	}
}

// A Let of a member that only reads (Count) or calls (Add): VBA's "wrong number of arguments or invalid property
// assignment" for a known member, 438 for an unknown one.
function readOnly(known: boolean): never {
	return raise(known ? 450 : 438)
}

// ---------------------------------------------------------------------------------------------------------------
// Collection

interface CollectionEntry {
	value: MacroValue
	// The folded key, or undefined.
	readonly key: string | undefined
}

const ADD_PARAMS: readonly string[] = ["item", "key", "before", "after"]
const INDEX_PARAMS: readonly string[] = ["index"]

const COLLECTION_MEMBERS: ReadonlySet<string> = new Set(["", "item", "add", "remove", "count"])

// VBA's Collection: items in order, reached by a 1-based position or by a String key that matches case-insensitively
// (keys are not readable back). Items are read-only: assigning one assigns the default member of the object it holds.
export class MacroCollection implements MacroNativeObject {
	readonly type = "object"
	readonly kind = "native"
	readonly className = "Collection"
	private readonly items: CollectionEntry[] = []
	private readonly keys = new Map<string, CollectionEntry>()
	// Ledger bytes of the keys the collection holds.
	private keyBytes = 0

	isType(name: string): boolean {
		return name === "collection" || name === "vba.collection"
	}

	member(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "":
			case "item":
				return handedOut(ctx, this.entry(ctx, required(bindArgs(args, names, INDEX_PARAMS), 0)).value)
			case "add":
				this.add(ctx, bindArgs(args, names, ADD_PARAMS))

				return EMPTY
			case "remove":
				this.remove(ctx, required(bindArgs(args, names, INDEX_PARAMS), 0))

				return EMPTY
			case "count":
				noArgs(args)

				return numberValue(this.items.length, "long")
			default:
				return raise(438)
		}
	}

	assign(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		names: MacroArgNames,
		value: MacroValue,
		set: boolean
	): MacroNativeResult {
		if (name !== "" && name !== "item") {
			return readOnly(COLLECTION_MEMBERS.has(name))
		}

		const held = this.entry(ctx, required(bindArgs(args, names, INDEX_PARAMS), 0)).value

		// Item is a method: `c(1) = v` assigns the default member of the object the item holds.
		if (set || held.type !== "object") {
			return raise(424)
		}

		return { type: "invoke", target: held, name: "", args: [], names: undefined, assign: { value, set: false } }
	}

	// For Each runs over the live items (a removal shifts the ones after it, as in VBA).
	enumerate(): MacroEnumerator {
		const items = this.items
		let position = 0

		return {
			next: () => {
				const entry = items[position]

				if (entry === undefined) {
					return undefined
				}

				position++

				return entry.value
			},
			visit: fn => {
				fn(this)
			}
		}
	}

	bytes(): number {
		return objectCost(0) + MACRO_LEDGER_COSTS.objectEntry * this.items.length + this.keyBytes
	}

	visit(fn: (value: MacroValue) => void): void {
		for (const entry of this.items) {
			fn(entry.value)
		}
	}

	private add(ctx: MacroNativeContext, args: readonly (MacroValue | undefined)[]): void {
		const item = required(args, 0)
		const keyArg = args[1]
		const before = args[2]
		const after = args[3]

		if (before !== undefined && after !== undefined) {
			raise(5)
		}

		let key: string | undefined

		if (keyArg !== undefined) {
			if (keyArg.type !== "string") {
				raise(13)
			}

			key = foldKey(ctx, keyArg.value)

			if (this.keys.has(key)) {
				raise(457)
			}
		}

		const items = this.items
		let at = items.length

		if (before !== undefined) {
			at = this.position(ctx, before)
		} else if (after !== undefined) {
			at = this.position(ctx, after) + 1
		}

		// A folded key was charged when it was built.
		ctx.ledger.charge(MACRO_LEDGER_COSTS.objectEntry)

		const value = storedCopy(ctx, item)
		const entry: CollectionEntry = { value, key }

		ctx.retain(value)

		if (at === items.length) {
			items.push(entry)
		} else {
			ctx.chargeSteps(items.length - at)
			items.splice(at, 0, entry)
		}

		if (key !== undefined) {
			this.keys.set(key, entry)
			this.keyBytes += stringCost(key.length)
		}
	}

	// The 0-based position Before or After names: a position or a key; error 5 when there is none.
	private position(ctx: MacroNativeContext, index: MacroValue): number {
		const scalar = scalarOf(index)

		if (scalar.type === "string") {
			const entry = this.keys.get(foldKey(ctx, scalar.value))

			if (entry === undefined) {
				return raise(5)
			}

			ctx.chargeSteps(this.items.length)

			return this.items.indexOf(entry)
		}

		const position = longArg(ctx, scalar)

		if (position < 1 || position > this.items.length) {
			return raise(5)
		}

		return position - 1
	}

	// The entry an Index names: a 1-based position (error 9 out of range) or a key (error 5 when absent).
	private entry(ctx: MacroNativeContext, index: MacroValue): CollectionEntry {
		const scalar = scalarOf(index)

		if (scalar.type === "string") {
			return this.keys.get(foldKey(ctx, scalar.value)) ?? raise(5)
		}

		const position = longArg(ctx, scalar)

		return this.items[position - 1] ?? raise(9)
	}

	private remove(ctx: MacroNativeContext, index: MacroValue): void {
		const scalar = scalarOf(index)
		const items = this.items
		let entry: CollectionEntry
		let at: number

		if (scalar.type === "string") {
			entry = this.entry(ctx, scalar)
			ctx.chargeSteps(items.length)
			at = items.indexOf(entry)

			if (at < 0) {
				terminate("internal", "Collection entry lost")
			}
		} else {
			at = longArg(ctx, scalar) - 1
			entry = items[at] ?? raise(9)
			ctx.chargeSteps(items.length - at)
		}

		items.splice(at, 1)

		if (entry.key !== undefined) {
			this.keys.delete(entry.key)
			this.keyBytes -= stringCost(entry.key.length)
		}

		ctx.release(entry.value)
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Scripting.Dictionary

interface DictionaryEntry {
	key: MacroValue
	value: MacroValue
	// A folded copy of a text key the entry owns (its ledger bytes), or undefined.
	folded: string | undefined
}

// The Map key of a Date or an error value: one box per serial or code, so they never meet numbers of the same value.
interface KeyBox {
	readonly kind: "date" | "error"
	readonly value: number
}

const KEY_PARAMS: readonly string[] = ["key"]
const DICTIONARY_ADD_PARAMS: readonly string[] = ["key", "item"]

const DICTIONARY_MEMBERS: ReadonlySet<string> = new Set([
	"",
	"item",
	"add",
	"exists",
	"key",
	"keys",
	"items",
	"remove",
	"removeall",
	"count",
	"comparemode"
])

// Scripting.Dictionary, in the sandbox: entries in insertion order, keyed by the coerced key. Keys are any
// scalar (Strings compared by CompareMode; numbers of any numeric type by value; Dates, Booleans, error values,
// Empty and Null each in their own space) or an object by identity. Reading the Item of a missing key adds it with
// Empty, as Office does.
export class MacroDictionary implements MacroNativeObject {
	readonly type = "object"
	readonly kind = "native"
	readonly className = "Dictionary"
	private entries = new Map<unknown, DictionaryEntry>()
	private readonly dateBoxes = new Map<number, KeyBox>()
	private readonly errorBoxes = new Map<number, KeyBox>()
	// vbBinaryCompare 0, vbTextCompare 1, vbDatabaseCompare 2.
	private compareMode = 0
	private keyBytes = 0

	isType(name: string): boolean {
		return name === "dictionary" || name === "scripting.dictionary"
	}

	member(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "":
			case "item": {
				const key = required(bindArgs(args, names, KEY_PARAMS), 0)
				const found = this.find(ctx, key)

				return found !== undefined ? handedOut(ctx, found.value) : this.insert(ctx, key, EMPTY).value
			}
			case "add": {
				const bound = bindArgs(args, names, DICTIONARY_ADD_PARAMS)
				const key = required(bound, 0)
				const item = required(bound, 1)

				if (this.find(ctx, key) !== undefined) {
					return raise(457)
				}

				this.insert(ctx, key, item)

				return EMPTY
			}
			case "exists":
				return booleanValue(this.find(ctx, required(bindArgs(args, names, KEY_PARAMS), 0)) !== undefined)
			case "remove":
				this.remove(ctx, required(bindArgs(args, names, KEY_PARAMS), 0))

				return EMPTY
			case "removeall":
				noArgs(args)
				this.removeAll(ctx)

				return EMPTY
			case "keys":
				return args.length === 1 && names === undefined ? this.entryAt(ctx, args[0]!).key : this.list(ctx, args, true)
			case "items":
				return args.length === 1 && names === undefined
					? handedOut(ctx, this.entryAt(ctx, args[0]!).value)
					: this.list(ctx, args, false)
			case "count":
				noArgs(args)

				return numberValue(this.entries.size, "long")
			case "comparemode":
				noArgs(args)

				return numberValue(this.compareMode, "long")
			case "key":
				// Key is write-only.
				return raise(451)
			default:
				return raise(438)
		}
	}

	assign(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		names: MacroArgNames,
		value: MacroValue,
		set: boolean
	): MacroNativeResult {
		switch (name) {
			case "":
			case "item": {
				if (set && value.type !== "object" && value.type !== "nothing") {
					return raise(424)
				}

				const key = required(bindArgs(args, names, KEY_PARAMS), 0)
				const found = this.find(ctx, key)

				if (found === undefined) {
					this.insert(ctx, key, value)

					return EMPTY
				}

				const old = found.value
				const stored = storedCopy(ctx, value)

				found.value = stored
				ctx.retain(stored)
				ctx.release(old)

				return EMPTY
			}
			case "key": {
				if (set) {
					return raise(450)
				}

				this.rename(ctx, required(bindArgs(args, names, KEY_PARAMS), 0), value)

				return EMPTY
			}
			case "comparemode": {
				noArgs(args)

				const mode = longArg(ctx, scalarOf(value))

				if (mode < 0 || this.entries.size > 0) {
					return raise(5)
				}

				this.compareMode = mode

				return EMPTY
			}
			default:
				return readOnly(DICTIONARY_MEMBERS.has(name))
		}
	}

	// For Each runs over the keys as they were when the loop started: a snapshot array, charged when it is taken,
	// that holds its keys (so a key object the loop has not reached yet outlives a RemoveAll) until the loop ends.
	// The VM's recount finds it, and the dictionary, through visit.
	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		const size = this.entries.size
		const snapshot = ctx.newArray([[0, size - 1]])
		const keys = snapshot.data

		ctx.chargeSteps(size)

		let i = 0

		for (const entry of this.entries.values()) {
			keys[i++] = entry.key
		}

		ctx.retain(snapshot)

		let position = 0
		let open = true

		return {
			next: () => (position < size ? slotValue(keys[position++]) : undefined),
			visit: fn => {
				fn(this)

				if (open) {
					fn(snapshot)
				}
			},
			close: () => {
				if (open) {
					open = false
					ctx.release(snapshot)
				}
			}
		}
	}

	bytes(): number {
		return objectCost(0) + MACRO_LEDGER_COSTS.objectEntry * this.entries.size + this.keyBytes
	}

	visit(fn: (value: MacroValue) => void): void {
		for (const entry of this.entries.values()) {
			fn(entry.key)
			fn(entry.value)
		}
	}

	// The Map key of a VBA key, and the folded text it had to build (owned by whoever keeps it). Arrays and Types
	// cannot be keys (13).
	private mapKey(
		ctx: MacroNativeContext,
		key: MacroValue,
		create: boolean
	): { readonly key: unknown; readonly folded: string | undefined } {
		switch (key.type) {
			case "string": {
				if (this.compareMode === 0) {
					ctx.chargeSteps(key.value.length)

					return { key: key.value, folded: undefined }
				}

				const folded = foldKey(ctx, key.value)

				return { key: folded, folded: folded === key.value ? undefined : folded }
			}
			case "number":
				// -0 and 0 are one key (Map compares with SameValueZero).
				return { key: key.value, folded: undefined }
			case "boolean":
				return { key: key.value, folded: undefined }
			case "date":
				return { key: this.box(this.dateBoxes, "date", key.value, create), folded: undefined }
			case "error":
				return { key: this.box(this.errorBoxes, "error", key.code, create), folded: undefined }
			case "empty":
				return { key: EMPTY, folded: undefined }
			case "null":
				return { key: NULL, folded: undefined }
			case "nothing":
				return { key: NOTHING, folded: undefined }
			case "object":
				return { key, folded: undefined }
			case "missing":
				return raise(449)
			default:
				return raise(13)
		}
	}

	private box(boxes: Map<number, KeyBox>, kind: "date" | "error", value: number, create: boolean): KeyBox | undefined {
		const existing = boxes.get(value)

		if (existing !== undefined || !create) {
			return existing
		}

		const box: KeyBox = { kind, value }

		boxes.set(value, box)

		return box
	}

	private find(ctx: MacroNativeContext, key: MacroValue): DictionaryEntry | undefined {
		const mapped = this.mapKey(ctx, key, false)

		return mapped.key === undefined ? undefined : this.entries.get(mapped.key)
	}

	private insert(ctx: MacroNativeContext, key: MacroValue, item: MacroValue): DictionaryEntry {
		// Charged and copied before the key's box is made, so a failure leaves nothing behind. A folded key was
		// charged when it was built.
		ctx.ledger.charge(MACRO_LEDGER_COSTS.objectEntry)

		const value = storedCopy(ctx, item)
		const mapped = this.mapKey(ctx, key, true)
		const folded = mapped.folded
		const entry: DictionaryEntry = { key, value, folded }

		this.entries.set(mapped.key, entry)
		this.keyBytes += folded === undefined ? 0 : stringCost(folded.length)
		ctx.retain(key)
		ctx.retain(value)

		return entry
	}

	private remove(ctx: MacroNativeContext, key: MacroValue): void {
		const mapped = this.mapKey(ctx, key, false)
		const entry = mapped.key === undefined ? undefined : this.entries.get(mapped.key)

		if (entry === undefined) {
			raise(ELEMENT_NOT_FOUND, "Element not found")
		}

		this.entries.delete(mapped.key)
		this.dropEntry(ctx, entry)
	}

	// An entry that left the map: its box, its folded key's bytes and its references.
	private dropEntry(ctx: MacroNativeContext, entry: DictionaryEntry): void {
		const key = entry.key

		if (key.type === "date") {
			this.dateBoxes.delete(key.value)
		} else if (key.type === "error") {
			this.errorBoxes.delete(key.code)
		}

		if (entry.folded !== undefined) {
			this.keyBytes -= stringCost(entry.folded.length)
		}

		ctx.release(key)
		ctx.release(entry.value)
	}

	private removeAll(ctx: MacroNativeContext): void {
		const entries = this.entries

		ctx.chargeSteps(entries.size)
		this.entries = new Map()
		this.dateBoxes.clear()
		this.errorBoxes.clear()
		this.keyBytes = 0

		for (const entry of entries.values()) {
			ctx.release(entry.key)
			ctx.release(entry.value)
		}
	}

	// `d.Key(old) = new`: the entry keeps its place and its item. Error 32811 when old is absent, 457 when new is
	// another entry's key.
	private rename(ctx: MacroNativeContext, oldKey: MacroValue, newKey: MacroValue): void {
		const from = this.mapKey(ctx, oldKey, false)
		const entry = from.key === undefined ? undefined : this.entries.get(from.key)

		if (entry === undefined) {
			raise(ELEMENT_NOT_FOUND, "Element not found")
		}

		const probe = this.mapKey(ctx, newKey, false)
		const clash = probe.key === undefined ? undefined : this.entries.get(probe.key)

		if (clash !== undefined && clash !== entry) {
			raise(457)
		}

		const to = this.mapKey(ctx, newKey, true)
		const folded = to.folded

		// Rebuilt in order, so the entry keeps its place (Map order is insertion order).
		const size = this.entries.size

		ctx.chargeSteps(size)

		const rebuilt = new Map<unknown, DictionaryEntry>()

		for (const [mapKey, current] of this.entries) {
			rebuilt.set(current === entry ? to.key : mapKey, current)
		}

		const oldValue = entry.key

		this.entries = rebuilt

		if (oldValue.type === "date" && !(newKey.type === "date" && newKey.value === oldValue.value)) {
			this.dateBoxes.delete(oldValue.value)
		} else if (oldValue.type === "error" && !(newKey.type === "error" && newKey.code === oldValue.code)) {
			this.errorBoxes.delete(oldValue.code)
		}

		if (entry.folded !== undefined) {
			this.keyBytes -= stringCost(entry.folded.length)
		}

		entry.key = newKey
		entry.folded = folded
		this.keyBytes += folded === undefined ? 0 : stringCost(folded.length)
		ctx.retain(newKey)
		ctx.release(oldValue)
	}

	// The entry an argument of Keys or Items names: the members take none, so VBA applies it to the 0-based array they
	// return (error 9 out of range).
	private entryAt(ctx: MacroNativeContext, index: MacroValue): DictionaryEntry {
		const position = longArg(ctx, scalarOf(index))

		if (position < 0 || position >= this.entries.size) {
			return raise(9)
		}

		ctx.chargeSteps(position + 1)

		let i = 0

		for (const entry of this.entries.values()) {
			if (i++ === position) {
				return entry
			}
		}

		return terminate("internal", "Dictionary entry lost")
	}

	// Keys or Items as a 0-based Variant array (whatever Option Base says), charged before it is built; Items holds
	// copies of arrays and Types.
	private list(ctx: MacroNativeContext, args: readonly MacroValue[], keys: boolean): MacroArray {
		noArgs(args)

		const size = this.entries.size
		const array = ctx.newArray([[0, size - 1]])

		ctx.chargeSteps(size)

		let i = 0

		for (const entry of this.entries.values()) {
			array.data[i++] = keys ? entry.key : storedCopy(ctx, entry.value)
		}

		return array
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The class table

const newCollection: MacroClassFactory = () => new MacroCollection()
const newDictionary: MacroClassFactory = () => new MacroDictionary()

// The library classes by every name `New` and CreateObject accept (lower-case): VBA's Collection,
// Scripting.Dictionary and VBScript.RegExp (builtins/regexp.ts); the allow-list is resolve.ts
// MACRO_CREATABLE_CLASSES, and a name there without a factory is error 429.
export const MACRO_LIBRARY_CLASSES: ReadonlyMap<string, MacroClassFactory> = new Map<string, MacroClassFactory>([
	["collection", newCollection],
	["vba.collection", newCollection],
	["dictionary", newDictionary],
	["scripting.dictionary", newDictionary],
	...MACRO_REGEXP_CLASSES
])
