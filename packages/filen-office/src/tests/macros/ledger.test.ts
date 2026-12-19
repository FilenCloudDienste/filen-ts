import { describe, expect, it } from "vitest"
import { MacroScalarError } from "../../core/macros/lang/coerce"
import { MacroTermination } from "../../core/macros/lang/errors"
import { arrayCost, MacroLedger, objectCost, ropeCost, stringCost } from "../../core/macros/lang/ledger"
import { MACRO_HEAP_LIMITS, MACRO_LEDGER_COSTS } from "../../core/macros/limits"

function thrown(fn: () => void): unknown {
	try {
		fn()
	} catch (error) {
		return error
	}

	return undefined
}

describe("heap ledger", () => {
	it("prices values from the pinned cost table", () => {
		expect(stringCost(10)).toBe(MACRO_LEDGER_COSTS.stringBase + 10 * MACRO_LEDGER_COSTS.stringPerChar)
		expect(ropeCost(10)).toBe(MACRO_LEDGER_COSTS.ropeNode + stringCost(10))
		expect(arrayCost(10)).toBe(MACRO_LEDGER_COSTS.arrayBase + 10 * MACRO_LEDGER_COSTS.arrayPerElement)
		expect(objectCost(2)).toBe(MACRO_LEDGER_COSTS.objectEntry + 2 * MACRO_LEDGER_COSTS.variantSlot)
	})

	it("never exceeds the default cap and only lowers it", () => {
		expect(new MacroLedger().cap).toBe(MACRO_HEAP_LIMITS.ledgerBytes)
		expect(new MacroLedger(MACRO_HEAP_LIMITS.ledgerBytes * 4).cap).toBe(MACRO_HEAP_LIMITS.ledgerBytes)
		expect(new MacroLedger(1000).cap).toBe(1000)
	})

	it("terminates (untrappable) when a charge does not fit even after a recount", () => {
		const ledger = new MacroLedger(1000)

		ledger.charge(900)

		const error = thrown(() => ledger.charge(200))

		expect(error).toBeInstanceOf(MacroTermination)
		expect(error).not.toBeInstanceOf(MacroScalarError)
		expect((error as MacroTermination).reason).toBe("memory")
	})

	it("recounts from the roots before giving up, keeping held and in-flight bytes", () => {
		const ledger = new MacroLedger(1000)
		let reachable = 100

		ledger.bind(() => reachable)
		ledger.charge(900)
		ledger.settle()
		ledger.charge(300)
		expect(ledger.recounts).toBe(1)
		expect(ledger.used).toBe(400)

		ledger.hold(200)
		reachable = 0
		ledger.settle()
		ledger.charge(700)
		expect(ledger.recounts).toBe(2)
		expect(ledger.used).toBe(200 + 700)
		expect(ledger.peak).toBe(900)

		// The current instruction's charges are not reachable yet: a recount keeps them.
		const inFlight = new MacroLedger(1000)

		inFlight.bind(() => 0)
		inFlight.charge(600)
		expect(thrown(() => inFlight.charge(500))).toBeInstanceOf(MacroTermination)
	})

	it("raises error 7 for one string or array over its per-value cap, before charging", () => {
		const ledger = new MacroLedger()
		const strings = thrown(() => ledger.chargeString(MACRO_HEAP_LIMITS.stringChars + 1))
		const arrays = thrown(() => ledger.chargeArray(MACRO_HEAP_LIMITS.arrayElements + 1))
		const dims = thrown(() => ledger.chargeArray(1, MACRO_HEAP_LIMITS.arrayDims + 1))

		for (const error of [strings, arrays, dims]) {
			expect(error).toBeInstanceOf(MacroScalarError)
			expect((error as MacroScalarError).number).toBe(7)
		}

		expect(ledger.used).toBe(0)
		ledger.chargeRope(100)
		expect(ledger.used).toBe(ropeCost(100))
	})

	it("charges a reply by its declared size and treats an impossible size as a protocol violation", () => {
		const ledger = new MacroLedger()

		ledger.chargeReply(4096)
		expect(ledger.used).toBe(4096)

		for (const bytes of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
			const error = thrown(() => ledger.chargeReply(bytes))

			expect(error).toBeInstanceOf(MacroTermination)
			expect((error as MacroTermination).reason).toBe("protocol")
		}

		const small = new MacroLedger(1000)

		expect((thrown(() => small.chargeReply(2000)) as MacroTermination).reason).toBe("memory")

		// Ledger units, not message bytes: a reply may be declared past the message cap, and fit.
		ledger.chargeReply(16 * 1024 * 1024 + 1)
		expect(ledger.used).toBe(4096 + 16 * 1024 * 1024 + 1)
	})

	it("charges an array's further dimensions", () => {
		expect(arrayCost(1, 8) - arrayCost(1)).toBe(7 * MACRO_LEDGER_COSTS.arrayPerDim)
		expect(arrayCost(0, 0)).toBe(arrayCost(0))

		const ledger = new MacroLedger()

		ledger.chargeArray(1, 8)
		expect(ledger.used).toBe(arrayCost(1, 8))
	})

	it("releases held bytes explicitly", () => {
		const ledger = new MacroLedger(1000)

		ledger.hold(600)
		ledger.drop(600)
		expect(ledger.held).toBe(0)
		expect(ledger.used).toBe(0)
		ledger.drop(50)
		expect(ledger.used).toBe(0)
	})
})
