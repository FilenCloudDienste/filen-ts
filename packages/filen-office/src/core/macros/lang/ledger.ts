import { MACRO_HEAP_LIMITS, MACRO_LEDGER_COSTS } from "../limits"
import { outOfMemory, terminate } from "./errors"

// The heap ledger: the primary hard bound on the memory a macro makes the
// sandbox worker hold, for one run and for the project state kept between runs. A worker that runs out of memory
// can take the whole tab with it, so the run must stop first.
//
// Accounting:
// - Every allocation is charged before it is made, at the conservative per-value costs of MACRO_LEDGER_COSTS:
//   strings (a concatenation also pays a rope node and its full flattened length), arrays (ReDim Preserve pays the
//   elements it adds when the array grows, and a new array while the old one is still held when it shrinks), copies,
//   objects, frames, Debug.Print output and bridge replies (by their declared size, before they are decoded).
// - Charges never go down on their own: what a macro drops is not known without reference counting every value.
//   When a charge would pass the cap, the VM recounts what is still reachable (module state, frames, the operand
//   stack, held bytes such as the bridge read cache) and the ledger restarts from that, plus what the current
//   instruction has charged and not yet stored anywhere. Only if the charge still does not fit is the run
//   terminated ("out of memory", untrappable).
// - A string cut from another and kept (a fixed-length store, LSet/RSet, Mid, Debug.Print, a refusal name) is
//   copied code unit by code unit first (variant.ts detachText), so in every engine it holds only the characters
//   charged, never its parent.
// - A single request over a per-value cap (string characters, array elements) is error 7 instead, raised before
//   anything is charged.

export function stringCost(chars: number): number {
	return MACRO_LEDGER_COSTS.stringBase + MACRO_LEDGER_COSTS.stringPerChar * chars
}

// A concatenation result: a rope node plus its flattened length (V8 may flatten it at any time).
export function ropeCost(chars: number): number {
	return MACRO_LEDGER_COSTS.ropeNode + stringCost(chars)
}

// An array of elements elements and dims dimensions: the base covers one dimension's bounds, each further one is
// a bounds pair of its own.
export function arrayCost(elements: number, dims = 1): number {
	return (
		MACRO_LEDGER_COSTS.arrayBase +
		MACRO_LEDGER_COSTS.arrayPerDim * Math.max(0, dims - 1) +
		MACRO_LEDGER_COSTS.arrayPerElement * elements
	)
}

// An object (class instance, Type value, native object) with fields Variant slots.
export function objectCost(fields: number): number {
	return MACRO_LEDGER_COSTS.objectEntry + MACRO_LEDGER_COSTS.variantSlot * fields
}

export function slotsCost(slots: number): number {
	return MACRO_LEDGER_COSTS.variantSlot * slots
}

// Error 7 unless a string of chars characters is within the per-value cap.
export function checkStringChars(chars: number): void {
	if (!(chars <= MACRO_HEAP_LIMITS.stringChars)) {
		outOfMemory()
	}
}

// Error 7 unless an array of elements elements and dims dimensions is within the per-value caps.
export function checkArrayShape(elements: number, dims: number): void {
	if (!(elements <= MACRO_HEAP_LIMITS.arrayElements) || dims > MACRO_HEAP_LIMITS.arrayDims) {
		outOfMemory()
	}
}

export class MacroLedger {
	readonly cap: number
	// Bytes charged: what was reachable at the last recount plus everything charged since.
	used = 0
	// The most used ever reached (run statistics).
	peak = 0
	// Bytes held outside VM values (the bridge read cache), released explicitly with drop.
	held = 0
	// Bytes charged by the instruction being executed: not reachable from any root yet, so a recount keeps them.
	inFlight = 0
	// Recounts done (statistics and tests).
	recounts = 0
	private recount: (() => number) | undefined

	constructor(cap: number = MACRO_HEAP_LIMITS.ledgerBytes) {
		this.cap = Math.min(cap, MACRO_HEAP_LIMITS.ledgerBytes)
	}

	// The walk that measures what is reachable (the VM's roots), in bytes, excluding held and in-flight bytes.
	bind(recount: () => number): void {
		this.recount = recount
	}

	// Charges bytes before they are allocated, terminating the run when they cannot fit even after a recount.
	charge(bytes: number): void {
		if (!(bytes >= 0)) {
			terminate("internal", "Invalid ledger charge")
		}

		if (this.used + bytes > this.cap) {
			this.collect()

			if (this.used + bytes > this.cap) {
				terminate("memory", "This macro was stopped: it used too much memory")
			}
		}

		this.used += bytes
		this.inFlight += bytes

		if (this.used > this.peak) {
			this.peak = this.used
		}
	}

	// Charges a string of chars characters (error 7 over the per-value cap).
	chargeString(chars: number): void {
		checkStringChars(chars)
		this.charge(stringCost(chars))
	}

	// Charges a concatenation result of chars characters (error 7 over the per-value cap).
	chargeRope(chars: number): void {
		checkStringChars(chars)
		this.charge(ropeCost(chars))
	}

	// Charges an array of elements elements (error 7 over the per-value caps).
	chargeArray(elements: number, dims = 1): void {
		checkArrayShape(elements, dims)
		this.charge(arrayCost(elements, dims))
	}

	// Charges a bridge reply by its declared size (ledger units, so it may pass the message cap a reply's message
	// bytes stay within), before it is decoded. A size that is not a byte count is a protocol violation; one the
	// ledger cannot hold ends the run out of memory.
	chargeReply(bytes: number): void {
		if (!Number.isSafeInteger(bytes) || bytes < 0) {
			terminate("protocol", "Invalid reply size")
		}

		this.charge(bytes)
	}

	// Charges bytes held outside VM values until drop releases them (the bridge read cache).
	hold(bytes: number): void {
		this.charge(bytes)
		this.held += bytes
		this.inFlight -= bytes
	}

	drop(bytes: number): void {
		const released = Math.min(bytes, this.held)

		this.held -= released
		this.used = Math.max(0, this.used - released)
	}

	// The instruction is done: what it charged is now reachable from the roots, or garbage.
	settle(): void {
		this.inFlight = 0
	}

	// Recounts from the roots.
	collect(): void {
		if (this.recount === undefined) {
			return
		}

		this.recounts++
		this.used = this.recount() + this.held + this.inFlight
	}
}
