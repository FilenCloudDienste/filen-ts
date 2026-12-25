import { describe, expect, it } from "vitest"
import { FormulaEngine } from "../core/sheet/formula/index"
import { MAX_LEVELS } from "../core/sheet/formula/functions/lambda"
import { engineCellFormula, engineFormula, shownFormula, storedFormula } from "../core/sheet/refs/formulaRefs"
import { calculate as calculateTyped, results, type Typed } from "./sheetEngineFixtures"
import { budget } from "./timing"

// LET, LAMBDA and the LAMBDA helpers against their pages on support.microsoft.com (each case cites it). Formulas are
// typed as in Excel and stored as a file stores them (storedFormula: _xlfn. and _xlpm. prefixes).

function calculate(rows: Typed[][]): Record<string, unknown> {
	return calculateTyped(rows, { stored: true })
}

// Formulas as a file stores them.
function calculateStored(rows: Typed[][]): Record<string, unknown> {
	return calculateTyped(rows, { stored: false })
}

describe("LET", () => {
	it("binds names in order, each in scope from the next argument", () => {
		// "LET function": =LET(x, 5, SUM(x, 1)) returns 6.
		expect(calculate([["=LET(x, 5, SUM(x, 1))", "=LET(x,2,y,x*3,x+y)", "=LET(x,1,LET(x,x+10,x)+x)"]])).toEqual({
			A1: 6,
			B1: 8,
			C1: 12
		})
	})

	it("binds a range, which functions read as one", () => {
		expect(calculate([[1, 2, 3, "=LET(r,A1:C1,SUM(r)*COUNT(r))"]])).toEqual({ D1: 18 })
		// An array it holds stays what it is, however often it is calculated with.
		expect(
			calculate([["=LET(x,{1,2,3},SUMPRODUCT(x*2)+SUM(x))", "=SUM(MAP({1,2},LAMBDA(v,LET(w,{1,1},SUMPRODUCT(w*v)+SUM(w)))))"]])
		).toEqual({
			A1: 18,
			B1: 10
		})
	})

	it("reads a cell its value names, and refuses a missing calculation", () => {
		expect(calculate([[4, "=LET(v,A1,v*v)", "=LET(x,1)", "=LET(x,1,y,2)"]])).toEqual({ B1: 16, C1: "!#VALUE!", D1: "!#VALUE!" })
	})
})

describe("LAMBDA", () => {
	it("is #CALC! when not called, and calls in place or by a LET name", () => {
		// "LAMBDA function": a LAMBDA in a cell without a call is #CALC!; =LAMBDA(number, number + 1)(1) returns 2.
		expect(calculate([["=LAMBDA(x,x+1)", "=LAMBDA(number, number + 1)(1)", "=LET(f,LAMBDA(a,b,a*b),f(3,4)+f(1,2))"]])).toEqual({
			A1: "!#CALC!",
			B1: 2,
			C1: 14
		})
	})

	it("is #VALUE! for the wrong number of arguments", () => {
		expect(calculate([["=LAMBDA(x,y,x+y)(1)", "=LAMBDA(x,x)(1,2)"]])).toEqual({ A1: "!#VALUE!", B1: "!#VALUE!" })
	})

	it("calls a parameter given a LAMBDA, stored with its prefix where it is called too", () => {
		// "LAMBDA function": a LAMBDA may be passed to another and called there; the file stores every use of a
		// parameter as _xlpm. (Excel reads a bare h( as an unknown function).
		const stored = "_xlfn.LET(_xlpm.g,_xlfn.LAMBDA(_xlpm.h,_xlpm.v,_xlpm.h(_xlpm.v)),_xlpm.g(_xlfn.LAMBDA(_xlpm.z,_xlpm.z*2),3))"

		expect(storedFormula(shownFormula(stored))).toBe(stored)
		expect(storedFormula("LAMBDA(n,SUM(n))")).toBe("_xlfn.LAMBDA(_xlpm.n,SUM(_xlpm.n))")
		expect(
			calculate([["=LET(g,LAMBDA(h,v,h(v)),g(LAMBDA(z,z*2),3))", "=LET(f,LAMBDA(me,n,IF(n<=0,0,n+me(me,n-1))),f(f,10))"]])
		).toEqual({ A1: 6, B1: 55 })
	})

	it("recurses as deep as MAX_LEVELS calls, whatever the engine's stack, and is #NUM! past it", () => {
		// "LAMBDA function": "Excel can return a #NUM! error if there are too many recursive calls". f(f,n) is n + 1 calls.
		const sum = (n: number): string => `=LET(f,LAMBDA(me,n,IF(n<=0,0,n+me(me,n-1))),f(f,${String(n)}))`
		// Each call evaluates twenty expressions inside one another.
		const deep = (n: number): string =>
			`=LET(f,LAMBDA(me,n,IF(n<=0,0,ABS(ABS(ABS(ABS(ABS(ABS(ABS(ABS(ABS(ABS(ABS(ABS(ABS(ABS(ABS(ABS(1+me(me,n-1))))))))))))))))))),f(f,${String(n)}))`
		const last = MAX_LEVELS - 1

		expect(calculate([[sum(last), sum(last + 1), deep(150), sum(10)]])).toEqual({
			A1: (last * (last + 1)) / 2,
			B1: "!#NUM!",
			C1: 150,
			D1: 55
		})
	})

	it("never keeps or sets aside a call reaching a volatile function: each draws its own value, and too deep is #NUM!", () => {
		// "RAND function": a new random number every time it is calculated. f(f,n) recurses n times to RAND; g calls it
		// twice with the same arguments, deep enough that a call that may be set aside would be.
		const random = "f,LAMBDA(me,n,IF(n<=0,RAND(),me(me,n-1)))"
		const twice = (n: number): string => `=LET(${random},g,LAMBDA(n,f(f,n)-f(f,n)),g(${String(n)}))`
		const results = calculate([[twice(30), twice(30), twice(30), twice(200), "=LET(f,LAMBDA(me,n,IF(n<=0,1,me(me,n-1))),f(f,200))"]])

		expect([results["A1"], results["B1"], results["C1"]].every(value => typeof value === "number")).toBe(true)
		expect([results["A1"], results["B1"], results["C1"]].some(value => value !== 0)).toBe(true)
		expect(results["D1"]).toBe("!#NUM!")
		// Without a volatile function, the same depth calculates.
		expect(results["E1"]).toBe(1)
	})

	it("treats a defined name's LAMBDA reaching a volatile function the same way", () => {
		const lambdas = new Set(["RND"])
		const aliases = new Map<string, string>()
		const cell = (formula: string): string => engineCellFormula(storedFormula(formula), aliases, lambdas) ?? ""
		const engine = new FormulaEngine(
			[{ name: "S", rows: [[cell("LET(g,LAMBDA(n,Rnd(n)-Rnd(n)),g(30))"), cell("Rnd(200)")]], formulas: [] }],
			[{ name: "Rnd", expression: engineFormula(storedFormula("LAMBDA(n,IF(n<=0,RAND(),Rnd(n-1)))"), aliases, lambdas) }]
		)

		try {
			expect(engine.result(0, 0, 0).value).not.toBe(0)
			expect(engine.result(0, 0, 0).error).toBeUndefined()
			expect(engine.result(0, 0, 1)).toEqual({ value: "#NUM!", error: true })
		} finally {
			engine.destroy()
		}
	})

	it(
		"bounds the work of a call reaching a volatile function that calls itself more than once",
		() => {
			// The number of calls doubles at each level: with no last call, or one too far down, #NUM! as without RAND.
			const started = performance.now()
			const results = calculate([
				[
					"=LET(f,LAMBDA(me,n,me(me,n-1)+me(me,n-2)*RAND()),f(f,5))",
					"=LET(f,LAMBDA(me,n,IF(n<=0,RAND(),me(me,n-1)+me(me,n-1))),f(f,60))",
					"=LET(f,LAMBDA(me,n,IF(n<=0,RAND(),me(me,n-1)+me(me,n-1))),f(f,14))"
				]
			])

			expect([results["A1"], results["B1"]]).toEqual(["!#NUM!", "!#NUM!"])
			expect(results["C1"]).toBeGreaterThan(0)
			expect(performance.now() - started).toBeLessThan(budget(20_000))
		},
		budget(60_000)
	)

	it("reads IF's condition inside a LAMBDA as the engine's IF does outside one", () => {
		expect(
			calculate([["", '=IF("",1,2)', '=LAMBDA(x,IF("",1,2))(0)', "=LAMBDA(x,IF(A1,1,2))(0)", '=LAMBDA(x,IF("no",1,2))(0)']])
		).toEqual({
			B1: 2,
			C1: 2,
			D1: 2,
			E1: "!#VALUE!"
		})
	})

	it("takes no text for a test of IFS inside a LAMBDA, as outside one", () => {
		expect(
			calculate([
				[
					"",
					'=IFS("",1,TRUE,2)',
					'=LAMBDA(x,IFS(x,1,TRUE,2))("")',
					'=LAMBDA(x,IFS(x,1,TRUE,2))("TRUE")',
					"=LET(r,IFS(A1,A2,TRUE,A1),r)",
					"=LAMBDA(x,IFS(x,1,TRUE,2))(0)"
				]
			])
		).toEqual({ B1: "!#VALUE!", C1: "!#VALUE!", D1: "!#VALUE!", E1: "!#VALUE!", F1: 2 })
	})

	it("calculates only the branch IF takes, so recursion ends at its last call", () => {
		// "IF function": the value_if_false is returned when the test is FALSE; the other is never needed.
		expect(
			calculate([["=LET(f,LAMBDA(me,n,IF(n=0,{1;2},VSTACK(me(me,n-1),n))),ROWS(f(f,300)))", '=LAMBDA(x,IF(x,,"no"))(TRUE)']])
		).toEqual({
			A1: 302,
			B1: 0
		})
	})

	it("gives each cell what it gives alone, however many recalculate together", () => {
		const cell = "=LET(f,LAMBDA(me,n,IF(n<=0,0,n+me(me,n-1))),f(f,1000))"
		const results = Object.values(calculate([Array.from({ length: 60 }, () => cell)]))

		expect(results).toEqual(Array.from({ length: 60 }, () => 500500))
	})

	it("tells long texts apart that differ only between their ends", () => {
		// Calls are found by a sample of a long text, then compared whole: texts alike at both ends stay apart.
		const text = (middle: number): string => `"${"a".repeat(300)}"&${String(middle)}&"${"b".repeat(300)}"`
		const list = `VSTACK(${[1, 2, 3, 2, 1].map(text).join(",")})`
		const sum = `=LET(f,LAMBDA(me,l,IF(ROWS(l)=1,VALUE(MID(INDEX(l,1),301,1)),VALUE(MID(INDEX(l,1),301,1))+me(me,DROP(l,1)))),g,LAMBDA(me,n,IF(n<=0,f(f,${list}),me(me,n-1))),g(g,60))`

		expect(calculate([[sum]])).toEqual({ A1: 9 })
	})

	it("recurses over a list of a thousand rows, and over a captured array of a thousand values", () => {
		// The common list recursion: the first value, then the LAMBDA over the rest (DROP).
		expect(
			calculate([
				[
					"=LET(f,LAMBDA(me,l,IF(ROWS(l)=1,INDEX(l,1),INDEX(l,1)+me(me,DROP(l,1)))),f(f,SEQUENCE(1000)))",
					"=LET(d,SEQUENCE(1000),f,LAMBDA(me,n,IF(n<=0,0,INDEX(d,n)+me(me,n-1))),f(f,1000))",
					'=LET(f,LAMBDA(me,n,IF(n<=0,0,ROWS(INDIRECT("A1:A"&n))+me(me,n-1))),f(f,300))',
					"=LET(f,LAMBDA(me,n,IF(n<=0,0,(TODAY()>0)+me(me,n-1))),f(f,300))"
				]
			])
		).toEqual({ A1: 500500, B1: 500500, C1: 45150, D1: 300 })
	})

	it("sees the names in scope where it is written, not where it is called", () => {
		expect(calculate([["=LET(y,1,f,LAMBDA(x,x+y),y,100,f(1))"]])).toEqual({ A1: 2 })
	})

	it("tells an argument left out (ISOMITTED)", () => {
		// "ISOMITTED function": =LAMBDA(x,y, IF(ISOMITTED(y),"Missing second argument",x+y))(1,)
		expect(
			calculate([
				[
					'=LAMBDA(x,y, IF(ISOMITTED(y),"Missing second argument",x+y))(1,)',
					'=LAMBDA(x,y, IF(ISOMITTED(y),"Missing second argument",x+y))(1,2)'
				]
			])
		).toEqual({ A1: "Missing second argument", B1: 3 })
	})

	it("takes a call without its optional parameters, which ISOMITTED tells", () => {
		// "LAMBDA function": a parameter in brackets is optional; a file declares it as _xlop.y and uses it as _xlpm.y.
		const add = "_xlfn.LAMBDA(_xlpm.x,_xlop.y,IF(_xlfn.ISOMITTED(_xlpm.y),_xlpm.x,_xlpm.x+_xlpm.y))"
		const both = "_xlfn.LAMBDA(_xlop.x,_xlop.y,_xlfn.ISOMITTED(_xlpm.x)+2*_xlfn.ISOMITTED(_xlpm.y))"
		const row = [
			2,
			`=${add}(A1)`,
			`=${add}(A1,5)`,
			`=${add}(A1,)`,
			`=${add}()`,
			`=${add}(1,2,3)`,
			`=${both}()`,
			`=${both}(,1)`,
			`=SUM(_xlfn.MAP(A1:A2,${add}))`,
			`=SUM(_xlfn.MAP(A1:A2,A1:A2,${add}))`,
			// A required parameter after an optional one: given, or the call is short of a value.
			"=_xlfn.LAMBDA(_xlop.x,_xlpm.y,_xlpm.y)(1)",
			"=_xlfn.LAMBDA(_xlpm.y,_xlop.y,_xlpm.y)(1)",
			"=_xlfn.LET(_xlop.y,1,_xlpm.y)"
		]

		expect(calculateStored([row, [3]])).toEqual({
			B1: 2,
			C1: 7,
			D1: 2,
			E1: "!#VALUE!",
			F1: "!#VALUE!",
			G1: 3,
			H1: 1,
			I1: 5,
			J1: 10,
			K1: "!#VALUE!",
			L1: "!#VALUE!",
			M1: "!#VALUE!"
		})
	})

	it("recurses deeper than the stack through a parameter left out", () => {
		const text =
			"_xlfn.LET(_xlpm.f,_xlfn.LAMBDA(_xlpm.me,_xlpm.n,_xlop.sum,IF(_xlpm.n<=0,IF(_xlfn.ISOMITTED(_xlpm.sum),-1,_xlpm.sum),_xlpm.me(_xlpm.me,_xlpm.n-1,IF(_xlfn.ISOMITTED(_xlpm.sum),0,_xlpm.sum)+_xlpm.n))),_xlpm.f(_xlpm.f,300)+_xlpm.f(_xlpm.f,0))"

		expect(calculateStored([[`=${text}`]])).toEqual({ A1: 45149 })
	})

	it("calls a defined name's LAMBDA without its optional parameter", () => {
		const lambdas = new Set(["ADDOPT"])
		const aliases = new Map<string, string>()
		const cell = (formula: string): string => engineCellFormula(formula, aliases, lambdas) ?? ""
		const engine = new FormulaEngine(
			[{ name: "S", rows: [[2, cell("AddOpt(A1)"), cell("AddOpt(A1,5)")]], formulas: [] }],
			[
				{
					name: "AddOpt",
					expression: engineFormula(
						"_xlfn.LAMBDA(_xlpm.x,_xlop.y,IF(_xlfn.ISOMITTED(_xlpm.y),_xlpm.x,_xlpm.x+_xlpm.y))",
						aliases,
						lambdas
					)
				}
			]
		)

		try {
			expect([engine.result(0, 0, 1).value, engine.result(0, 0, 2).value]).toEqual([2, 7])
			engine.set(0, [{ row: 0, col: 0, content: 3 }])
			expect([engine.result(0, 0, 1).value, engine.result(0, 0, 2).value]).toEqual([3, 8])
		} finally {
			engine.destroy()
		}
	})

	it("is a value: chosen by IF, IFS, CHOOSE or SWITCH, or given by another LAMBDA or a LET", () => {
		// "LAMBDA function": a LAMBDA is a value like any other until it is called.
		expect(
			calculate([
				[
					1,
					"=LET(f,IF(A1=1,LAMBDA(x,x+1),LAMBDA(x,x)),f(1))",
					"=LET(f,IFS(A1=2,LAMBDA(x,x),TRUE,LAMBDA(x,x+2)),f(1))",
					"=LET(f,CHOOSE(A1+1,LAMBDA(x,x),LAMBDA(x,x+3)),f(1))",
					'=LET(f,SWITCH(A1,2,LAMBDA(x,x),1,LAMBDA(x,x+4)),g,SWITCH("no",2,1,LAMBDA(x,x*10)),f(1)+g(1))',
					"=LET(add,LAMBDA(x,LAMBDA(y,x+y)),inc,add(A1),inc(5))",
					"=LET(f,LET(k,10,LAMBDA(x,x+k)),f(1))",
					"=LET(pick,LAMBDA(k,CHOOSE(k,LAMBDA(x,x+1),LAMBDA(x,x+2))),two,pick(2),two(1))",
					"=LET(add,LAMBDA(x,LAMBDA(y,x+y)),f,IF(A1=1,add(7),add(8)),f(1))",
					"=SUM(MAP(A1:A2,IF(A1=1,LAMBDA(x,x*2),LAMBDA(x,x))))"
				],
				[5]
			])
		).toEqual({ B1: 2, C1: 3, D1: 4, E1: 15, F1: 6, G1: 11, H1: 3, I1: 8, J1: 12 })
	})

	it("is #CALC! where a value is wanted, whatever chose it", () => {
		expect(
			calculate([
				[
					"=IF(TRUE,LAMBDA(x,x))",
					"=LET(f,LAMBDA(x,x),f)",
					"=LAMBDA(x,LAMBDA(y,x+y))(1)",
					"=LET(f,LAMBDA(x,x),f+1)",
					"=MAP(1,LAMBDA(x,LAMBDA(y,y)))",
					"=SUM(LAMBDA(x,x))",
					"=LET(f,IF(FALSE,LAMBDA(x,x)),f)",
					"=LET(f,IF(1/0,LAMBDA(x,x),LAMBDA(x,x)),f(1))",
					"=LET(f,CHOOSE(3,LAMBDA(x,x),LAMBDA(x,x)),f(1))"
				]
			])
		).toEqual({
			A1: "!#CALC!",
			B1: "!#CALC!",
			C1: "!#CALC!",
			D1: "!#CALC!",
			E1: "!#CALC!",
			F1: "!#CALC!",
			G1: false,
			H1: "!#DIV/0!",
			I1: "!#VALUE!"
		})
	})

	it("draws the test of a chosen LAMBDA once", () => {
		const cell = "=LET(f,IF(RAND()<0.5,LAMBDA(x,x),LAMBDA(x,x)),f(1))"

		expect(Object.values(calculate([Array.from({ length: 20 }, () => cell)]))).toEqual(Array.from({ length: 20 }, () => 1))
	})

	it("calculates only the choice taken inside a LAMBDA, as a calculation or in one", () => {
		// "SWITCH function", "CHOOSE function": the recursion of the choice not taken would never end.
		const rest = "me(me,n-1)+me(me,n-2)"
		const recursion = (body: string, from: number): string => `=LET(f,LAMBDA(me,n,${body}),f(f,${String(from)}))`

		expect(
			calculate([
				[
					recursion(`IF(n<2,n,${rest})`, 10),
					recursion(`IFS(n<2,n,TRUE,${rest})`, 10),
					recursion(`SWITCH(n,0,0,1,1,${rest})`, 10),
					recursion(`CHOOSE(MIN(n,2)+1,0,1,${rest})`, 10),
					recursion("CHOOSE((n<=0)+1,n+me(me,n-1),0)", 5),
					recursion("1+SWITCH(n,0,0,me(me,n-1))", 5),
					recursion("n+CHOOSE((n<=0)+1,me(me,n-1),0)", 200),
					"=SUM(MAP(SEQUENCE(3),LAMBDA(x,SUMPRODUCT(CHOOSE({1,2},x,10)+0))))",
					"=SUM(MAP(SEQUENCE(3),LAMBDA(x,SUMPRODUCT(SWITCH({1,2,3},x,10,0)+0))))"
				]
			])
		).toEqual({ A1: 55, B1: 55, C1: 55, D1: 55, E1: 15, F1: 6, G1: 20_100, H1: 36, I1: 30 })
	})

	it("recurses deeper than the stack with a LAMBDA as each call's result", () => {
		// f(n) is the LAMBDA adding n + (n - 1) + … + 1 to its argument.
		expect(calculate([["=LET(f,LAMBDA(me,n,IF(n<=0,LAMBDA(x,x),LET(g,me(me,n-1),LAMBDA(x,g(x)+n)))),h,f(f,40),h(1))"]])).toEqual({
			A1: 821
		})
	})

	it("reads a chain of choices once for each value", () => {
		const chain = (name: string, level: number): string =>
			level === 0
				? "x"
				: name === "IF"
					? `IF(x>${String(level * 10)},g(x),${chain(name, level - 1)})`
					: `IFS(x>${String(level * 10)},g(x),TRUE,${chain(name, level - 1)})`
		const formula = (name: string): string =>
			`=LET(g,LAMBDA(y,IF(y>1,y,IF(y>0,2,3))),SUM(MAP(SEQUENCE(4000,1,1,0),LAMBDA(x,${chain(name, 60)}))))`
		const started = performance.now()

		expect(calculate([[formula("IF"), formula("IFS")]])).toEqual({ A1: 4000, B1: 4000 })
		expect(performance.now() - started).toBeLessThan(budget(1500))
	})
})

describe("the LAMBDA helpers", () => {
	it("MAP gives the LAMBDA of each value, over parallel arrays", () => {
		// "MAP function": =MAP(A1:C2, LAMBDA(a, IF(a>4,a*a,a))).
		expect(
			calculate([
				[1, 2, 5, "=INDEX(MAP(A1:C2, LAMBDA(a, IF(a>4,a*a,a))),1,3)", "=SUM(MAP(A1:C2,LAMBDA(a,IF(a>4,a*a,a))))"],
				[6, 3, 4, "=SUM(MAP(A1:C1,A2:C2,LAMBDA(a,b,a*b)))", "=MAP(A1:C1,LAMBDA(a,b,a))"]
			])
		).toEqual({ D1: 25, E1: 71, D2: 32, E2: "!#VALUE!" })
	})

	it("REDUCE folds, from the first value without an initial one; SCAN keeps each step", () => {
		// "REDUCE function": =REDUCE(, A1:C2, LAMBDA(a,b,a+b^2)) is the sum of squares.
		expect(
			calculate([
				[
					1,
					2,
					3,
					"=REDUCE(, A1:C2, LAMBDA(a,b,a+b^2))",
					"=REDUCE(1,A1:C2,LAMBDA(a,b,IF(b>2,a*b,a)))",
					"=INDEX(SCAN(0,A1:C1,LAMBDA(a,b,a+b)),1,3)"
				],
				[
					4,
					5,
					6,
					"=REDUCE(0,A1:C2,LAMBDA(a,n,IF(ISEVEN(n),1+a, a)))",
					"=SUM(SCAN(0,A2:C2,LAMBDA(a,b,a+b)))",
					"=REDUCE(0,A1:C1,LAMBDA(a,a))"
				]
			])
		).toEqual({ D1: 91, E1: 360, F1: 6, D2: 3, E2: 28, F2: "!#VALUE!" })
	})

	it("BYROW and BYCOL give one value per row or column; an array from the LAMBDA is #CALC!", () => {
		// "BYROW function": "anything but a single value returned from the LAMBDA function returns a #CALC error".
		expect(
			calculate([
				[
					1,
					2,
					"=INDEX(BYROW(A1:B2,LAMBDA(r,SUM(r))),2,1)",
					"=INDEX(BYCOL(A1:B2,LAMBDA(c,MAX(c))),1,2)",
					"=INDEX(BYROW(A1:B2,LAMBDA(r,r)),1,1)"
				],
				[3, 4, "=BYROW(A1:B2)", null, null]
			])
		).toEqual({ C1: 7, D1: 4, E1: "!#CALC!", C2: "!#CALC!" })
	})

	it("MAKEARRAY builds from 1-based positions and refuses a size below 1", () => {
		// "MAKEARRAY function": "Setting a row or col argument to a value < 1 or to a non-number returns a #VALUE! error."
		expect(
			calculate([
				[
					"=INDEX(MAKEARRAY(3,3,LAMBDA(r,c,r*c)),3,2)",
					"=SUM(MAKEARRAY(2,3,LAMBDA(r,c,r+c)))",
					"=MAKEARRAY(0,2,LAMBDA(r,c,1))",
					'=MAKEARRAY("a",2,LAMBDA(r,c,1))'
				]
			])
		).toEqual({ A1: 6, B1: 21, C1: "!#VALUE!", D1: "!#VALUE!" })
	})
})

describe("recalculation through LET and the LAMBDA helpers", () => {
	it("follows the cells they read, after rows are inserted too", () => {
		const formulas = ["=LET(x,A1,x*2)", "=SUM(MAP(A1:A2,LAMBDA(v,v*10)))", "=REDUCE(0,A1:A2,LAMBDA(a,b,a+b))"]
		const engine = new FormulaEngine(
			[{ name: "S", rows: [[1, ...formulas.map(text => engineCellFormula(storedFormula(text.slice(1))) ?? "")], [2]], formulas: [] }],
			[]
		)

		try {
			const values = (row: number): unknown[] => [1, 2, 3].map(col => engine.result(0, row, col).value)

			expect(values(0)).toEqual([2, 30, 3])
			engine.set(0, [{ row: 0, col: 0, content: 5 }])
			expect(values(0)).toEqual([10, 70, 7])
			engine.insert(0, "rows", 0, 1)
			engine.set(0, [{ row: 2, col: 0, content: 4 }])
			expect(values(1)).toEqual([10, 90, 9])
		} finally {
			engine.destroy()
		}
	})
})

describe("a function named in a LAMBDA's place", () => {
	it("is called with the values a helper gives (stored as _xleta.)", () => {
		expect(
			calculate([
				[1, 2, "=INDEX(BYROW(A1:B2,_xleta.SUM),2,1)", "=INDEX(BYCOL(A1:B2,_xleta.MAX),1,2)", "=SUM(MAP(A1:B2,_xleta.ABS))"],
				[-3, 4, "=REDUCE(0,A1:B2,_xleta.MAX)", null, null]
			])
		).toEqual({ C1: 1, D1: 4, E1: 10, C2: 4 })
	})

	it("is chosen by IF, IFS, CHOOSE or SWITCH as a LAMBDA is", () => {
		expect(
			calculateStored([
				[
					1,
					2,
					"=INDEX(_xlfn.BYROW(A1:B2,IF(A1=1,_xleta.SUM,_xleta.MAX)),2,1)",
					'=_xlfn.LET(_xlpm.f,_xlfn.SWITCH("Max","Sum",_xleta.SUM,"Max",_xleta.MAX),INDEX(_xlfn.BYROW(A1:B2,_xlpm.f),2,1))',
					"=INDEX(_xlfn.BYROW(A1:B2,CHOOSE(2,_xleta.SUM,_xleta.MIN)),2,1)",
					"=INDEX(_xlfn.BYROW(A1:B2,_xlfn.IFS(A1=2,_xleta.SUM,TRUE,_xleta.MAX)),2,1)"
				],
				[-3, 4]
			])
		).toEqual({ C1: 1, D1: 4, E1: -3, F1: 4 })
	})
})

// A1:B4, the last cell empty, over their heads.
const DATA: Typed[][] = [
	[1, 10],
	[2, 20],
	[4, 30],
	[8, null],
	["n", "t"]
]

describe("references bound to names", () => {
	it("gives a cell or a range to what reads a reference", () => {
		// In Excel a name bound to a reference is one, as is what MAP, BYROW, BYCOL, REDUCE and SCAN take from a range.
		expect(
			calculate([
				[1, 10, "=LET(r,A2,OFFSET(r,1,0))", "=LET(r,A2,s,r,OFFSET(s,1,0))", "=LET(r,A1,ISREF(r))", "=LET(r,A1+1,ISREF(r))"],
				[
					2,
					20,
					"=LAMBDA(r,OFFSET(r,1,1))(A1)",
					"=LET(r,INDEX(A1:A3,2),OFFSET(r,1,0))",
					"=LET(r,OFFSET(A1,1,0),OFFSET(r,1,0))",
					null
				],
				[
					4,
					30,
					"=SUM(MAP(A1:A3,LAMBDA(r,SUM(OFFSET(r,0,1)))))",
					"=SUM(BYROW(A1:A3,LAMBDA(r,SUM(OFFSET(r,0,1)))))",
					"=SUM(BYCOL(A1:B2,LAMBDA(c,SUM(OFFSET(c,1,0)))))",
					"=REDUCE(0,A1:A3,LAMBDA(a,r,a+SUM(OFFSET(r,0,1))))"
				]
			])
		).toEqual({ C1: 4, D1: 4, E1: true, F1: false, C2: 20, D2: 4, E2: 4, C3: 60, D3: 60, E3: 56, F3: 60 })
	})

	it("gives the cell a defined name stands for", () => {
		const cell = (formula: string): string => engineCellFormula(storedFormula(formula)) ?? ""
		const engine = new FormulaEngine(
			[{ name: "S", rows: [[1, cell("LET(r,Start,OFFSET(r,1,0))"), cell("LET(r,Start,r+1)")], [2]], formulas: [] }],
			[{ name: "Start", expression: "S!$A$1" }]
		)

		try {
			expect([engine.result(0, 0, 1).value, engine.result(0, 0, 2).value]).toEqual([2, 2])
			engine.set(0, [{ row: 0, col: 0, content: 5 }])
			engine.set(0, [{ row: 1, col: 0, content: 7 }])
			expect([engine.result(0, 0, 1).value, engine.result(0, 0, 2).value]).toEqual([7, 6])
		} finally {
			engine.destroy()
		}
	})

	it("gives the cell a defined name's function gives", () => {
		const names = {
			PICKED: "INDEX(S!$A$1:$A$3,2)",
			LAST: "INDEX(S!$A$1:$A$3,COUNTA(S!$A$1:$A$3)-1)",
			TEXTED: 'INDIRECT("S!A2")',
			CHOSEN: "IF(1,S!$A$2)",
			LOOKED: "XLOOKUP(20,S!$A$1:$A$3,S!$A$1:$A$3)"
		}
		const cell = (formula: string): string => engineCellFormula(storedFormula(formula)) ?? ""
		const uses = ["ROW(r)", "OFFSET(r,1,0)", "SUM(A1:r)", "ISREF(r)", "r"]
		const engine = new FormulaEngine(
			[
				{
					name: "S",
					rows: [10, 20, 30].map((number, row) => [
						number,
						...(row > 0 ? [] : Object.keys(names).flatMap(name => uses.map(use => cell(`LET(r,${name},${use})`))))
					]),
					formulas: []
				}
			],
			Object.entries(names).map(([name, expression]) => ({ name, expression }))
		)
		const all = (): unknown[] =>
			Object.keys(names).flatMap((_, at) => uses.map((_use, use) => engine.result(0, 0, 1 + at * uses.length + use).value))

		try {
			expect(all()).toEqual(Object.keys(names).flatMap(() => [2, 30, 30, true, 20]))
			engine.set(0, [{ row: 2, col: 0, content: 31 }])
			expect(all()).toEqual(Object.keys(names).flatMap(() => [2, 31, 30, true, 20]))
		} finally {
			engine.destroy()
		}
	})

	it("gives the reference IF, IFS, SWITCH, CHOOSE or XLOOKUP gives", () => {
		// "IF function", "CHOOSE function", "XLOOKUP function": each gives a reference among its arguments as one.
		const formulas: readonly (readonly [formula: string, value: unknown])[] = [
			["LET(r,CHOOSE(1,A1:A4,B1:B4),SUM(r))", 15],
			["LET(r,IF(A1=1,A1:A4,B1:B4),SUM(r))", 15],
			["LET(r,IFS(A1=2,A1:A4,TRUE,B1:B4),SUM(r))", 60],
			["LET(r,SWITCH(A1,2,A1:A4,B1:B4),SUM(r))", 60],
			["LET(r,IF(A1=1,A1:A4,B1:B4),SUM(FILTER(r,r>1)))", 14],
			["LET(r,CHOOSE(2,A1,A3),OFFSET(r,0,1))", 30],
			["LET(r,IF(TRUE,CHOOSE(2,A1,A3)),ROW(r))", 3],
			["LAMBDA(r,LET(q,CHOOSE(1,r,A1),ROW(q)))(A2)", 2],
			["SUM(MAP(CHOOSE(1,A1:A4,B1:B4),LAMBDA(c,ROW(c))))", 10],
			["LET(first,XLOOKUP(1,A1:A4,A1:A4),last,XLOOKUP(8,A1:A4,A1:A4),SUM(first:last))", 15],
			["LET(r,XLOOKUP(4,A1:A4,A1:A4),OFFSET(r,0,1))", 30],
			["LET(r,XLOOKUP(2,A1:A4,A1:B4),SUM(r)*10+ROW(r))", 222],
			['LET(r,XLOOKUP("t",A5:B5,A1:B4),SUM(r)*10+COLUMN(r))', 602],
			["LET(r,XLOOKUP(5,A1:A4,B1:B4,,-1),ROW(r))", 3],
			["LET(r,XLOOKUP(2,A1:A4,IF(TRUE,B1:B4)),ROW(r))", 2],
			// An empty cell stays one.
			['LET(r,XLOOKUP(8,A1:A4,B1:B4),r="")', true],
			["LET(r,XLOOKUP(8,A1:A4,B1:B4),r)", 0]
		]

		expect(
			results(
				DATA,
				formulas.map(([formula]) => `=${formula}`),
				{ stored: true }
			)
		).toEqual(formulas.map(([, value]) => value))
	})

	it("gives what IF, IFS, SWITCH, CHOOSE and XLOOKUP give where that is no reference", () => {
		const formulas: readonly (readonly [formula: string, value: unknown])[] = [
			["LET(r,IF(FALSE,A1:A4),r)", false],
			["LET(r,IF(TRUE,,A1:A4),r)", 0],
			['LET(r,IF("x",A1,A2),r)', "!#VALUE!"],
			["LET(r,IF(1/0,A1,A2),r)", "!#DIV/0!"],
			["LET(r,IFS(FALSE,A1),r)", "!#N/A"],
			["LET(r,SWITCH(9,1,A1),r)", "!#N/A"],
			["LET(r,CHOOSE(3,A1,A2),r)", "!#VALUE!"],
			["SUMPRODUCT(LET(r,IF({1,0,1},A1,A2),r))", 4],
			["SUMPRODUCT(LET(r,CHOOSE({1,2},B1:B3,A1:A3),r))", 67],
			["LET(r,XLOOKUP(9,A1:A4,B1:B4),r)", "!#N/A"],
			['LET(r,XLOOKUP(9,A1:A4,B1:B4,"none"),r)', "none"],
			["LET(r,XLOOKUP(2,A1:A4,B1:B3),r)", "!#VALUE!"],
			["LET(r,XLOOKUP(2,A1:A4,{5;6;7;8}),r)", 6],
			// An array of values looked up.
			["SUMPRODUCT(LET(r,XLOOKUP({4,1},A1:A4,B1:B4),r)*{10,1})", 310],
			["SUMPRODUCT(LET(r,XLOOKUP({9,2},A1:A4,B1:B4,1),r)*{10,1})", 30]
		]

		expect(
			results(
				DATA,
				formulas.map(([formula]) => `=${formula}`),
				{ stored: true }
			)
		).toEqual(formulas.map(([, value]) => value))
	})

	it("reads one cell as its value everywhere else", () => {
		expect(
			calculate([
				[
					3,
					"x",
					null,
					"=LET(r,A1,IF(r>2,r*2,0))",
					"=LET(r,C1,ISBLANK(r)&LEN(r)&(r=0))",
					"=LAMBDA(n,IF(n,n&B1,0))(A1)",
					"=LET(f,LAMBDA(me,n,IF(n<=0,0,n+me(me,n-1))),f(f,A1))",
					'=LET(r,A1,TYPE(r)&TEXT(r,"0.0"))',
					"=MAP(A1,LAMBDA(r,r))",
					"=REDUCE(,A1,LAMBDA(a,b,a+b))",
					"=REDUCE(A1,A1:A1,LAMBDA(a,b,a+b))",
					"=LET(r,INDEX(A1:C1,1,3),r)",
					"=SUM(LET(r,INDEX(A1:B1,{1,2}),r))"
				]
			])
		).toEqual({ D1: 6, E1: "TRUE0TRUE", F1: "3x", G1: 6, H1: "13.0", I1: 3, J1: 3, K1: 6, L1: 0, M1: 3 })
	})

	it("pads and repeats the arrays MAP is given as before", () => {
		expect(
			calculate([
				[1, 10, "=SUM(MAP(A1:A3,B1:B2,LAMBDA(a,b,IFERROR(a+b,100))))", "=SUM(MAP(A1:A3,B1,LAMBDA(a,b,a+b)))"],
				[2, 20, null, null],
				[4, null, null, null]
			])
		).toEqual({ C1: 133, D1: 37 })
	})
})
