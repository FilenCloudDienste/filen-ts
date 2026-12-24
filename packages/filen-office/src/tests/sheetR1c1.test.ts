import { describe, expect, it } from "vitest"
import { r1c1ToA1 } from "../core/sheet/clipboard/r1c1"
import { openKeys, sheetBody } from "./sheetKeysFixtures"
import { firstTile, tileEntry } from "./sheetSessionFixtures"

// R1C1 formulas from the clipboard: which R and C are references and which are a LAMBDA's or LET's own names.

describe("r1c1ToA1", () => {
	it("leaves a LAMBDA's and LET's lower-case names", () => {
		expect(r1c1ToA1("BYROW(R[0]C[-3]:R[4]C[-1],LAMBDA(r,SUM(r)))", 4, 4)).toBe("BYROW(B5:D9,LAMBDA(r,SUM(r)))")
		expect(r1c1ToA1("MAKEARRAY(2,2,LAMBDA(r,c,r*c))", 0, 4)).toBe("MAKEARRAY(2,2,LAMBDA(r,c,r*c))")
		expect(r1c1ToA1("LET(c,R[0]C[-1],c*2)", 4, 4)).toBe("LET(c,D5,c*2)")
		expect(r1c1ToA1("LET(rc,R[0]C[-1],rc*2)", 4, 4)).toBe("LET(rc,D5,rc*2)")
	})

	it("leaves the upper-case names a formula declares, whatever case they are read in", () => {
		expect(r1c1ToA1("BYROW(R[0]C[-3]:R[4]C[-1],LAMBDA(R,SUM(R)))", 4, 4)).toBe("BYROW(B5:D9,LAMBDA(R,SUM(R)))")
		expect(r1c1ToA1("BYROW(R[0]C[-1],LAMBDA(r,SUM(R)))", 4, 4)).toBe("BYROW(D5,LAMBDA(r,SUM(R)))")
		expect(r1c1ToA1("MAKEARRAY(2,2,lambda ( R , C , R*C))", 0, 4)).toBe("MAKEARRAY(2,2,lambda ( R , C , R*C))")
		expect(r1c1ToA1("LET(x,SUM({1,2},R[0]C[-1]),RC,x+1,RC*2)", 4, 4)).toBe("LET(x,SUM({1,2},D5),RC,x+1,RC*2)")
	})

	it("reads upper-case R and C no name is declared for as the cell's own row and column", () => {
		expect(r1c1ToA1("ROWS(C)", 0, 1)).toBe("ROWS(B:B)")
		expect(r1c1ToA1("COLUMNS(R)", 1, 0)).toBe("COLUMNS(2:2)")
		expect(r1c1ToA1("SUM(C:C[1])", 0, 2)).toBe("SUM(C:D)")
		expect(r1c1ToA1("SUM(Prices!C)", 0, 3)).toBe("SUM(Prices!D:D)")
		// A LET's values and result, and quoted text, declare nothing.
		expect(r1c1ToA1("LET(x,C,ROWS(C))", 0, 1)).toBe("LET(x,B:B,ROWS(B:B))")
		expect(r1c1ToA1('ROWS(C)&"LAMBDA(C,1)"', 0, 1)).toBe('ROWS(B:B)&"LAMBDA(C,1)"')
	})

	it("reads a declared letter after a sheet or in a whole-column range as a reference", () => {
		expect(r1c1ToA1("LET(C,2,C*SUM(Prices!C)*SUM(C:C[1]))", 0, 2)).toBe("LET(C,2,C*SUM(Prices!C:C)*SUM(C:D))")
	})
})

describe("pasted R1C1 formulas", () => {
	it("calculates a LAMBDA whose variable is named r", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1, 2, 3]]) }] })
		const html =
			'<table><tr><td data-sheets-formula="=BYROW(R[0]C[-4]:R[0]C[-2],LAMBDA(r,SUM(r)))" data-sheets-value="{&quot;1&quot;:3,&quot;3&quot;:6}">6</td></tr></table>'
		const result = await session.command({ type: "clipboard.pasteHtml", sheet: 0, at: { row: 0, col: 4 }, html, text: "6" })
		const entry = tileEntry(await firstTile(session, 0), 0, 4)

		expect(result.ok).toBe(true)
		expect({ text: entry?.text, input: entry?.input }).toEqual({ text: "6", input: "=BYROW(A1:C1,LAMBDA(r,SUM(r)))" })
	})
})
