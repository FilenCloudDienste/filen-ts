import { describe, expect, it } from "vitest"
import type { Expr, ModuleAst, ModuleItem, ProcedureDeclaration, Statement } from "../../core/macros/lang/ast"
import { parseModule, type MacroParseError } from "../../core/macros/lang/parser"
import { MACRO_PARSE_LIMITS, MACRO_PROJECT_LIMITS } from "../../core/macros/limits"

function parse(source: string): ModuleAst {
	const result = parseModule(source, "Module1")

	if (!result.ok) {
		throw new Error(`${result.error.message} at ${result.error.line}:${result.error.col}`)
	}

	return result.module
}

function parseError(source: string): MacroParseError {
	const result = parseModule(source, "Module1")

	if (result.ok) {
		throw new Error("expected a syntax error")
	}

	return result.error
}

function procedure(item: ModuleItem | undefined): ProcedureDeclaration {
	if (item?.type !== "procedure") {
		throw new Error("expected a procedure")
	}

	return item
}

// The statements of a Sub wrapped around body.
function body(source: string): readonly Statement[] {
	return procedure(parse(`Sub T()\n${source}\nEnd Sub`).items[0]).body
}

function only(source: string): Statement {
	const statements = body(source)

	expect(statements).toHaveLength(1)

	const [statement] = statements

	if (statement === undefined) {
		throw new Error("no statement")
	}

	return statement
}

function expr(source: string): Expr {
	const statement = only(`x = ${source}`)

	if (statement.type !== "assign") {
		throw new Error("expected an assignment")
	}

	return statement.value
}

// A compact rendering of an expression tree for precedence tests.
function show(e: Expr | undefined): string {
	if (e === undefined) {
		return "_"
	}

	switch (e.type) {
		case "number":
			return String(e.value)
		case "string":
			return JSON.stringify(e.value)
		case "ident":
			return e.name
		case "binary":
			return `(${show(e.left)} ${e.op} ${show(e.right)})`
		case "unary":
			return `(${e.op} ${show(e.operand)})`
		case "paren":
			return `[${show(e.expr)}]`
		case "member":
			return `${e.object === undefined ? "" : show(e.object)}.${e.name}`
		case "bang":
			return `${e.object === undefined ? "" : show(e.object)}!${e.name}`
		case "index":
			return `${show(e.target)}(${e.args.map(a => (a.name === undefined ? "" : `${a.name}:=`) + show(a.value)).join(", ")})`
		case "constant":
			return e.value
		case "me":
			return "Me"
		case "typeOf":
			return `TypeOf ${show(e.expr)} Is ${e.typeName.name}`
		case "new":
			return `New ${e.typeName.name}`
		case "date":
			return `#${e.value}#`
		case "addressOf":
			return `AddressOf ${e.name.name}`
		case "fileNumber":
			return `#${show(e.expr)}`
	}
}

describe("macro parser: module items", () => {
	it("parses options, declarations and procedures", () => {
		const module = parse(
			[
				'Attribute VB_Name = "Module1"',
				"Option Explicit",
				"Option Base 1",
				"Option Compare Text",
				"Option Private Module",
				"DefLng A-C, X",
				"Implements IWidget",
				"Public Const Rate As Double = 0.5, Other = 2",
				"Private Type Point",
				"    x As Long",
				"    tags(1 To 3) As String",
				"    label As String * 10",
				"End Type",
				"Public Enum Colour",
				"    [_First] = 0",
				"    Red",
				"    Blue = 4",
				"End Enum",
				"Private WithEvents app As Application, counter As Long, items() As Variant",
				"Dim grid(1 To 10, 5) As New Collection",
				"Public Event Changed(ByVal value As Long)",
				'Private Declare PtrSafe Function GetTickCount Lib "kernel32" Alias "GetTickCount" () As Long',
				"Public Static Function Total&(ByVal a As Long, Optional ByRef b = 1, ParamArray rest()) As Long()",
				"End Function",
				"Property Get Value() As Variant",
				"End Property",
				"Friend Property Let Value(ByVal v As Variant)",
				"End Property",
				"Property Set Target(ByVal o As Object)",
				"End Property"
			].join("\r\n")
		)

		expect(module.items.map(i => i.type)).toEqual([
			"option",
			"option",
			"option",
			"option",
			"defType",
			"implements",
			"constants",
			"typeDecl",
			"enumDecl",
			"variables",
			"variables",
			"event",
			"declare",
			"procedure",
			"procedure",
			"procedure",
			"procedure"
		])
		expect(module.items.slice(0, 4)).toMatchObject([
			{ option: "explicit", value: undefined },
			{ option: "base", value: "1" },
			{ option: "compare", value: "text" },
			{ option: "private", value: "module" }
		])
		expect(module.items[4]).toMatchObject({
			keyword: "deflng",
			ranges: [
				{ from: "a", to: "c" },
				{ from: "x", to: "x" }
			]
		})
		expect(module.items[6]).toMatchObject({
			scope: "public",
			constants: [{ key: "rate", asType: { key: "double" } }, { key: "other" }]
		})
		expect(module.items[7]).toMatchObject({
			visibility: "private",
			key: "point",
			members: [{ key: "x" }, { key: "tags", bounds: [{}] }, { key: "label", asType: { key: "string", stringLength: { value: 10 } } }]
		})
		expect(module.items[8]).toMatchObject({ members: [{ key: "_first" }, { key: "red", value: undefined }, { key: "blue" }] })
		expect(module.items[9]).toMatchObject({
			scope: "private",
			variables: [
				{ key: "app", withEvents: true },
				{ key: "counter", bounds: undefined },
				{ key: "items", bounds: [] }
			]
		})
		expect(module.items[10]).toMatchObject({ scope: "dim", variables: [{ key: "grid", isNew: true, asType: { key: "collection" } }] })
		expect(module.items[12]).toMatchObject({ type: "declare", key: "gettickcount", lib: "kernel32", alias: "GetTickCount" })

		const total = procedure(module.items[13])

		expect(total).toMatchObject({
			kind: "function",
			visibility: "public",
			isStatic: true,
			key: "total",
			suffix: "&",
			returnType: { key: "long", array: true }
		})
		expect(total.params).toMatchObject([
			{ key: "a", passing: "byVal", asType: { key: "long" } },
			{ key: "b", passing: "byRef", optional: true, defaultValue: { value: 1 } },
			{ key: "rest", paramArray: true, array: true }
		])
		expect(module.items.slice(14).map(i => (i.type === "procedure" ? [i.kind, i.visibility] : []))).toEqual([
			["propertyGet", undefined],
			["propertyLet", "friend"],
			["propertySet", undefined]
		])
	})

	it("takes a keyword as a Type member name when a type follows", () => {
		const module = parse("Type T\nCode As String\nType As String\nNext As Long: End As Date\nEnd Type")

		expect(module.items).toMatchObject([
			{
				type: "typeDecl",
				members: [
					{ key: "code" },
					{ name: "Type", key: "type", asType: { key: "string" }, line: 3, col: 1 },
					{ key: "next", asType: { key: "long" } },
					{ key: "end", asType: { key: "date" } }
				]
			}
		])
		// Without a type, with bounds, or in an Enum it stays a keyword.
		expect(parseError("Type T\nNext\nEnd Type")).toMatchObject({ message: "Expected member name", line: 2, col: 1 })
		expect(parseError("Type T\nTo(3) As Long\nEnd Type")).toMatchObject({ message: "Expected member name", line: 2, col: 1 })
		expect(parseError("Enum E\nNext = 1\nEnd Enum").message).toBe("Expected member name")
		expect(parseError("Type T\nType As String").message).toBe("Expected End Type")
	})

	it("tells an Event declaration from a name", () => {
		const module = parse(
			[
				"Public Event Changed(ByVal value As Long)",
				"Event Closed",
				"Public Event As Object",
				"Private Event, other As Long",
				"Dim event(3)",
				"Sub A(Event, Optional b)",
				"Set Event = Nothing",
				"x = event.Source",
				"End Sub"
			].join("\n")
		)

		expect(module.items).toMatchObject([
			{ type: "event", key: "changed", visibility: "public" },
			{ type: "event", key: "closed" },
			{ type: "variables", scope: "public", variables: [{ key: "event", asType: { key: "object" } }] },
			{ type: "variables", scope: "private", variables: [{ key: "event" }, { key: "other" }] },
			{ type: "variables", scope: "dim", variables: [{ key: "event", bounds: [{}] }] },
			{
				type: "procedure",
				params: [{ key: "event" }, { key: "b" }],
				body: [
					{ type: "assign", set: true, target: { key: "event" } },
					{ type: "assign", value: { type: "member", key: "source", object: { key: "event" } } }
				]
			}
		])
		expect(parseError("Event").message).toBe("Invalid outside procedure")
	})

	it("takes names that start with an underscore", () => {
		expect(parse("Private _x As Integer\nSub _Helper()\nobj._Get 1\n_y = _x\nEnd Sub").items).toMatchObject([
			{ type: "variables", variables: [{ key: "_x" }] },
			{
				type: "procedure",
				key: "_helper",
				body: [
					{ type: "call", callee: { type: "member", key: "_get" } },
					{ type: "assign", target: { key: "_y" }, value: { key: "_x" } }
				]
			}
		])
	})

	it("keeps every branch of #If, including Declare in inactive ones", () => {
		const module = parse(
			[
				"#Const DEBUG_MODE = 1",
				"#If VBA7 And Win64 Then",
				'    Private Declare PtrSafe Sub Sleep Lib "kernel32" (ByVal ms As LongPtr)',
				"#ElseIf Mac Then",
				"    Private x As Long",
				"#Else",
				'    Private Declare Sub Sleep Lib "kernel32" (ByVal ms As Long)',
				"#End If",
				"Sub A()",
				"#If DEBUG_MODE Then",
				"    Debug.Print 1",
				"#End If",
				"End Sub"
			].join("\n")
		)

		expect(module.items[0]).toMatchObject({ type: "conditionalConstant", key: "debug_mode" })
		expect(module.items[1]).toMatchObject({
			type: "conditional",
			branches: [{ body: [{ type: "declare" }] }, { body: [{ type: "variables" }] }, { cond: undefined, body: [{ type: "declare" }] }]
		})
		expect(procedure(module.items[2]).body).toMatchObject([{ type: "conditional", branches: [{ body: [{ type: "debugPrint" }] }] }])
	})

	it("records procedure positions", () => {
		const module = parse("Option Explicit\n\n  Private Sub Go()\n    x = 1\n  End Sub")
		const go = procedure(module.items[1])

		expect(go).toMatchObject({ line: 3, col: 3, endLine: 5 })
		expect(go.body[0]).toMatchObject({ line: 4, col: 5 })
	})
})

describe("macro parser: statements", () => {
	it("parses assignments, Set, Let, Mid, LSet and RSet", () => {
		expect(only("x = 1")).toMatchObject({ type: "assign", set: false, target: { type: "ident", key: "x" } })
		expect(only("Let x = 1")).toMatchObject({ type: "assign", set: false })
		expect(only("Set d = New Scripting.Dictionary")).toMatchObject({
			type: "assign",
			set: true,
			value: { type: "new", typeName: { key: "scripting.dictionary" } }
		})
		expect(only("Set o = Nothing")).toMatchObject({ value: { type: "constant", value: "nothing" } })
		expect(only("ws.Cells(1, 2).Value = 3")).toMatchObject({ type: "assign", target: { type: "member", key: "value" } })
		expect(only("a(1, 2) = 3")).toMatchObject({ type: "assign", target: { type: "index" } })
		expect(only("a (1) = 3")).toMatchObject({ type: "assign", target: { type: "index", args: [{ value: { value: 1 } }] } })
		expect(only('Mid$(s, 2, 3) = "abc"')).toMatchObject({ type: "midAssign", bytes: false, start: { value: 2 }, length: { value: 3 } })
		expect(only('MidB(s, 2) = "a"')).toMatchObject({ type: "midAssign", bytes: true, length: undefined })
		expect(only("LSet r = s")).toMatchObject({ type: "lset" })
		expect(only("RSet r = s")).toMatchObject({ type: "rset" })
		expect(only("rs!Name = 1")).toMatchObject({ type: "assign", target: { type: "bang", name: "Name" } })
	})

	it("parses calls with and without parentheses", () => {
		expect(only('MsgBox "hi", vbOKOnly')).toMatchObject({
			type: "call",
			callee: { key: "msgbox" },
			args: [{ value: { value: "hi" } }, {}],
			explicit: false
		})
		expect(only("Call Foo(1, , c:=3)")).toMatchObject({
			type: "call",
			explicit: true,
			callee: { key: "foo" },
			args: [{ value: { value: 1 } }, { value: undefined }, { key: "c", value: { value: 3 } }]
		})
		expect(only("Call Foo")).toMatchObject({ type: "call", args: [] })
		expect(only("obj.Method")).toMatchObject({ type: "call", callee: { type: "member", key: "method" }, args: [] })
		// `Foo (a)` passes a by value.
		expect(only("Foo (a)")).toMatchObject({ type: "call", args: [{ value: { type: "paren", expr: { key: "a" } } }] })
		expect(only("Foo (a) + 1, b")).toMatchObject({
			type: "call",
			args: [{ value: { type: "binary", left: { type: "paren" } } }, { value: { key: "b" } }]
		})
		expect(only("Foo a, , c")).toMatchObject({ args: [{ value: { key: "a" } }, { value: undefined }, { value: { key: "c" } }] })
		expect(only("Foo -1")).toMatchObject({ args: [{ value: { type: "unary", op: "-" } }] })
		expect(only('Range("A1").Select')).toMatchObject({ type: "call", callee: { type: "member", key: "select" } })
		expect(only("Debug.Assert x > 1")).toMatchObject({ type: "call", callee: { type: "member", key: "assert" } })
		expect(only("Foo byVal x")).toMatchObject({ args: [{ byVal: true }] })
	})

	it("parses With blocks and leading member access", () => {
		const statement = only('With ws.Range("A1")\n.Value = 1\n!Field = 2\nMsgBox .Text\n.Font.Bold = True\nEnd With')

		expect(statement).toMatchObject({
			type: "with",
			body: [
				{ type: "assign", target: { type: "member", object: undefined, key: "value" } },
				{ type: "assign", target: { type: "bang", object: undefined } },
				{ type: "call", callee: { key: "msgbox" }, args: [{ value: { type: "member", object: undefined, key: "text" } }] },
				{ type: "assign", target: { type: "member", key: "bold", object: { type: "member", key: "font" } } }
			]
		})
		// A continuation before "." continues the chain.
		expect(only('ActiveSheet _\n    .Name = "x"')).toMatchObject({ type: "assign", target: { type: "member", key: "name" } })
	})

	it("parses Debug.Print lists", () => {
		expect(only("Debug.Print a; b, c;")).toMatchObject({
			type: "debugPrint",
			items: [
				{ expr: { key: "a" }, separator: ";" },
				{ expr: { key: "b" }, separator: "," },
				{ expr: { key: "c" }, separator: ";" }
			]
		})
		expect(only("Debug.Print")).toMatchObject({ type: "debugPrint", items: [] })
	})

	it("parses block and single-line If", () => {
		expect(only("If a Then\nx = 1\nElseIf b Then\nx = 2\nElse\nx = 3\nEnd If")).toMatchObject({
			type: "if",
			singleLine: false,
			branches: [{ cond: { key: "a" } }, { cond: { key: "b" } }],
			elseBody: [{ type: "assign" }]
		})
		expect(only("If a Then x = 1: y = 2 Else z = 3")).toMatchObject({
			type: "if",
			singleLine: true,
			branches: [{ body: [{ type: "assign" }, { type: "assign" }] }],
			elseBody: [{ type: "assign" }]
		})
		expect(only("If a Then If b Then x = 1 Else y = 2")).toMatchObject({
			branches: [{ body: [{ type: "if", elseBody: [{}] }] }],
			elseBody: undefined
		})
		expect(only("If a Then 100")).toMatchObject({ branches: [{ body: [{ type: "goto", label: "100" }] }] })
		expect(only('If a Then MsgBox "x" Else MsgBox "y"')).toMatchObject({
			branches: [{ body: [{ type: "call" }] }],
			elseBody: [{ type: "call" }]
		})
		expect(only("If a Then\nEndIf")).toMatchObject({ type: "if" })
	})

	it("parses a block statement written on the line of a single-line If", () => {
		const branch = (source: string): unknown => {
			const statement = only(source)

			return statement.type === "if" ? { then: statement.branches[0]?.body, else: statement.elseBody } : statement
		}

		expect(branch("If a Then For i = 1 To 2: x = i: Next i")).toMatchObject({
			then: [{ type: "for", body: [{ type: "assign" }], next: { key: "i" } }],
			else: undefined
		})
		expect(branch("If a Then For i = 1 To 2: For j = 1 To 2: Next j, i: y = 1 Else z = 1")).toMatchObject({
			then: [{ type: "for", next: { key: "i" }, body: [{ type: "for", next: { key: "j" } }] }, { type: "assign" }],
			else: [{ type: "assign" }]
		})
		expect(branch("If a Then For Each v In c: Foo v: Next Else For Each v In d: Next")).toMatchObject({
			then: [{ type: "forEach", body: [{ type: "call" }] }],
			else: [{ type: "forEach", body: [] }]
		})
		expect(branch("If a Then Do While b: b = False: Loop Else Do: Loop Until c")).toMatchObject({
			then: [{ type: "do", condition: { position: "pre" }, body: [{ type: "assign" }] }],
			else: [{ type: "do", condition: { position: "post" } }]
		})
		expect(branch("If a Then While b: b = False: Wend")).toMatchObject({ then: [{ type: "while", body: [{ type: "assign" }] }] })
		expect(branch("If a Then With b: .c = 1: End With Else x = 1")).toMatchObject({
			then: [{ type: "with", body: [{ type: "assign" }] }],
			else: [{ type: "assign" }]
		})
		expect(branch("If a Then Select Case b: Case 1: x = 1: Case Else: x = 2: End Select Else x = 3")).toMatchObject({
			then: [{ type: "select", cases: [{ body: [{ type: "assign" }] }], elseBody: [{ type: "assign" }] }],
			else: [{ type: "assign" }]
		})
		// Continued lines are one logical line.
		expect(branch("If a Then For i = 1 To 2: _\nx = i: _\nNext")).toMatchObject({ then: [{ type: "for" }] })
	})

	it("refuses a block statement that leaves the line of a single-line If", () => {
		const message = "Multi-line block inside a single-line If"

		for (const source of [
			"If a Then For i = 1 To 2\nx = i\nNext",
			"If a Then For i = 1 To 2: x = i\nNext",
			"If a Then For i = 1 To 2: x = i:\nNext",
			"If a Then For Each v In c\nNext",
			"If a Then Do\nLoop",
			"If a Then x = 1 Else Do: x = 2\nLoop",
			"If a Then While b\nWend",
			"If a Then With b: .c = 1\nEnd With",
			"If a Then Select Case b\nCase 1\nEnd Select",
			"If a Then Select Case b:\nCase 1: End Select",
			"If a Then Select Case b: Case 1\nEnd Select"
		]) {
			expect(parseError(`Sub A()\n${source}\nEnd Sub`), source).toMatchObject({ message, line: 2 })
		}

		expect(parseError("Sub A()\nIf a Then If b Then\nEnd If\nEnd Sub").message).toBe("Block If inside a single-line If")
		// Else does not close a loop, and Next cannot close a For outside the If.
		expect(parseError("Sub A()\nIf a Then For i = 1 To 2: x = i Else y = 1\nEnd Sub").message).toBe("Else without If")
		expect(parseError("Sub A()\nFor i = 1 To 2\nIf a Then For j = 1 To 2: Next j, i\nEnd Sub").message).toBe("Next without For")
		expect(parseError("Sub A()\nFor i = 1 To 2\nIf a Then For j = 1 To 2: Next j,\ni\nEnd Sub").message).toBe("Next without For")
	})

	it("parses Select Case with Is, To and lists", () => {
		expect(only("Select Case n\nCase 1, 2: x = 1\nCase 3 To 5\nCase Is >= 10, < 0\nCase Else\nx = 0\nEnd Select")).toMatchObject({
			type: "select",
			cases: [
				{
					tests: [
						{ kind: "value", value: { value: 1 } },
						{ kind: "value", value: { value: 2 } }
					],
					body: [{ type: "assign" }]
				},
				{ tests: [{ kind: "range", from: { value: 3 }, to: { value: 5 } }], body: [] },
				{
					tests: [
						{ kind: "is", op: ">=" },
						{ kind: "is", op: "<" }
					]
				}
			],
			elseBody: [{ type: "assign" }]
		})
	})

	it("parses For, For Each and multi-variable Next", () => {
		expect(only("For i = 1 To 10 Step 2\nx = i\nNext i")).toMatchObject({
			type: "for",
			counter: { key: "i" },
			from: { value: 1 },
			to: { value: 10 },
			step: { value: 2 },
			next: { key: "i" }
		})
		expect(only("For Each c In ws.Cells\nNext")).toMatchObject({
			type: "forEach",
			element: { key: "c" },
			collection: { type: "member" },
			next: undefined
		})

		const nested = only("For i = 1 To 2\nFor j = 1 To 2\nFor k = 1 To 2\nNext k, j, i")

		expect(nested).toMatchObject({
			type: "for",
			next: { key: "i" },
			body: [{ type: "for", next: { key: "j" }, body: [{ type: "for", next: { key: "k" } }] }]
		})
		expect(body("For i = 1 To 2\nFor j = 1 To 2\nNext j, i\nx = 1")).toHaveLength(2)
	})

	it("parses Do, While and Exit", () => {
		expect(only("Do While x < 3\nx = x + 1\nLoop")).toMatchObject({ type: "do", condition: { kind: "while", position: "pre" } })
		expect(only("Do\nExit Do\nLoop Until x")).toMatchObject({
			type: "do",
			condition: { kind: "until", position: "post" },
			body: [{ type: "exit", what: "do" }]
		})
		expect(only("Do: Loop")).toMatchObject({ type: "do", condition: undefined, body: [] })
		expect(only("While x\nWend")).toMatchObject({ type: "while", cond: { key: "x" } })
		expect(body("Exit Sub\nExit Function\nExit Property\nExit For").map(s => (s.type === "exit" ? s.what : ""))).toEqual([
			"sub",
			"function",
			"property",
			"for"
		])
	})

	it("parses labels, GoTo, On Error and Resume", () => {
		const statements = body(
			[
				"On Error GoTo Handler",
				"On Local Error Resume Next",
				"On Error GoTo 0",
				"On Error GoTo -1",
				"10 x = 1",
				"GoTo 10",
				"Handler:",
				"Resume Next",
				"Resume",
				"Resume 0",
				"Resume Handler"
			].join("\n")
		)

		expect(statements).toMatchObject([
			{ type: "onError", action: { kind: "goto", label: "handler" } },
			{ type: "onError", action: { kind: "resumeNext" } },
			{ type: "onError", action: { kind: "disable" } },
			{ type: "onError", action: { kind: "reset" } },
			{ type: "label", key: "10" },
			{ type: "assign" },
			{ type: "goto", label: "10" },
			{ type: "label", key: "handler", name: "Handler" },
			{ type: "resume", target: { kind: "next" } },
			{ type: "resume", target: { kind: "same" } },
			{ type: "resume", target: { kind: "same" } },
			{ type: "resume", target: { kind: "label", label: "handler" } }
		])
		// `Rem` after a line number or a label is a comment.
		expect(body("10 Rem hello world\n20 x = 1: Rem tail\nL1: Rem tail")).toMatchObject([
			{ type: "label", key: "10" },
			{ type: "label", key: "20" },
			{ type: "assign" },
			{ type: "label", key: "l1" }
		])
		// Escape-attempt label names are plain data.
		expect(body("constructor:\nGoTo constructor")).toMatchObject([
			{ type: "label", key: "constructor" },
			{ type: "goto", label: "constructor" }
		])
	})

	it("parses ReDim, Erase, Dim, Static, Const, Stop and End", () => {
		expect(
			body(
				"Dim a As Long, b$\nStatic n As Integer\nConst k = 3\nReDim Preserve arr(1 To n, 2) As String\nReDim Me.items(5)\nErase a, b\nStop\nEnd"
			)
		).toMatchObject([
			{ type: "variables", scope: "dim", variables: [{ key: "a" }, { key: "b", suffix: "$" }] },
			{ type: "variables", scope: "static" },
			{ type: "constants", scope: "dim" },
			{
				type: "redim",
				preserve: true,
				targets: [
					{
						target: { key: "arr" },
						bounds: [
							{ lower: { value: 1 }, upper: { key: "n" } },
							{ lower: undefined, upper: { value: 2 } }
						],
						asType: { key: "string" }
					}
				]
			},
			{ type: "redim", preserve: false, targets: [{ target: { type: "member", object: { type: "me" } } }] },
			{ type: "erase" },
			{ type: "stop" },
			{ type: "end" }
		])
	})

	it("parses ReDim of an array reached through indexed elements", () => {
		const target = (source: string): unknown => {
			const statement = only(source)
			const [first] = statement.type === "redim" ? statement.targets : []

			return (
				first && {
					target: show(first.target),
					bounds: first.bounds.map(b => [show(b.lower), show(b.upper)]),
					as: first.asType?.key
				}
			)
		}

		expect(target("ReDim Preserve arr(i).items(5)")).toEqual({ target: "arr(i).items", bounds: [["_", "5"]], as: undefined })
		expect(target("ReDim .rows(i, 2).cells(1 To 5) As String")).toEqual({
			target: ".rows(i, 2).cells",
			bounds: [["1", "5"]],
			as: "string"
		})
		expect(target("ReDim Me.a(1).b.c(2).d(n, 1 To 3)")).toEqual({
			target: "Me.a(1).b.c(2).d",
			bounds: [
				["_", "n"],
				["1", "3"]
			],
			as: undefined
		})
		expect(target("ReDim a(1)!Row(2).items(5)")).toEqual({ target: "a(1)!Row(2).items", bounds: [["_", "5"]], as: undefined })
		expect(only("ReDim a(1).b(2), c(3)")).toMatchObject({
			targets: [
				{ target: { object: { type: "index", args: [{ name: undefined, value: { value: 1 }, byVal: false }], line: 2, col: 8 } } },
				{ target: { key: "c" } }
			]
		})
		// Bounds are no index, and an element is not resized.
		expect(parseError("Sub A()\nReDim a(1 To 2).b(3)\nEnd Sub")).toMatchObject({ message: "Expected array index", line: 2, col: 8 })
		expect(parseError("Sub A()\nReDim a().b(3)\nEnd Sub")).toMatchObject({ message: "Expected array index", line: 2, col: 8 })
		expect(parseError("Sub A()\nReDim a(1)(5)\nEnd Sub")).toMatchObject({ message: "Expected end of statement", line: 2, col: 11 })
		expect(parseError("Sub A()\nReDim a(1).b\nEnd Sub").message).toBe("Expected (")
	})

	it("represents refused and unsupported statements without parsing their operands", () => {
		expect(
			body(
				[
					'Open "C:\\x.txt" For Output As #1',
					'Print #1, "a#"; b#',
					"Write #1, x",
					"Input #1, y",
					"Line Input #1, s",
					"Get #1, , rec",
					"Put #1, 5, rec",
					"Seek #1, 10",
					"Lock #1",
					"Unlock #1",
					"Get 1, , rec",
					"Put fn, 5, rec",
					"Seek 1, 10",
					"Lock 1, 2 To 3",
					"Unlock fn",
					"Reset",
					"Width #1, 80",
					'Name "a" As "b"',
					"Close #1",
					"Close",
					"GoSub Sub1",
					"Return",
					"On n GoTo a, b",
					"RaiseEvent Changed(1)"
				].join("\n")
			).map(s => (s.type === "refused" || s.type === "unsupported" ? `${s.type}:${s.statement}` : s.type))
		).toEqual([
			"refused:Open",
			"refused:Print",
			"refused:Write",
			"refused:Input",
			"refused:Line Input",
			"refused:Get",
			"refused:Put",
			"refused:Seek",
			"refused:Lock",
			"refused:Unlock",
			"refused:Get",
			"refused:Put",
			"refused:Seek",
			"refused:Lock",
			"refused:Unlock",
			"refused:Reset",
			"refused:Width",
			"refused:Name",
			"refused:Close",
			"refused:Close",
			"unsupported:GoSub",
			"unsupported:Return",
			"unsupported:On GoTo",
			"unsupported:RaiseEvent"
		])
		// The same words stay ordinary names when no "#" follows.
		expect(body('width = 5\nName = "x"\ninput = 1')).toMatchObject([{ type: "assign" }, { type: "assign" }, { type: "assign" }])
		expect(only("If a Then Close #1 Else x = 1")).toMatchObject({
			branches: [{ body: [{ type: "refused" }] }],
			elseBody: [{ type: "assign" }]
		})
	})

	it("skips date literals, bracketed names and member names inside refused operands", () => {
		const kinds = (source: string): string[] => body(source).map(s => (s.type === "refused" ? `refused:${s.statement}` : s.type))

		// The ":" of a time inside a date literal does not end the statement.
		expect(kinds("Print #1, #12:30:00 PM#\nWrite #1, #1/1/2000 10:00:00#: x = 1")).toEqual(["refused:Print", "refused:Write", "assign"])
		// A "#…" span that is not a valid date literal leaves the ":" separator in place.
		expect(kinds("Close #1: Close #2\nPrint #1: x = 1")).toEqual(["refused:Close", "refused:Close", "refused:Print", "assign"])
		// `[Else]` and `x.Else` / `x!Else` are names, not the Else keyword.
		expect(kinds("Print #1, [Else]\nPrint #1, x.Else, y!Else\nWrite #1, [a b]: x = 1")).toEqual([
			"refused:Print",
			"refused:Print",
			"refused:Write",
			"assign"
		])
		expect(only("If a Then Print #1, x.Else, [Else] Else x = 1")).toMatchObject({
			branches: [{ body: [{ type: "refused" }] }],
			elseBody: [{ type: "assign" }]
		})
	})

	it("refuses Get, Put, Seek, Lock and Unlock with a parenthesized file number", () => {
		expect(
			body("Seek (n), pos\nGet (n), , rec\nPut (1), 5, rec\nLock (n)\nUnlock (n), 1 To 2").map(s =>
				s.type === "refused" ? `refused:${s.statement}` : s.type
			)
		).toEqual(["refused:Seek", "refused:Get", "refused:Put", "refused:Lock", "refused:Unlock"])
		// `Name(…)` is still an ordinary use of the word.
		expect(body("Name(1) = 2")).toMatchObject([{ type: "assign" }])
	})

	it("parses Shell, Kill and other refused calls as ordinary calls for the resolver", () => {
		expect(body('Shell "cmd"\nKill "x"\nSendKeys "y"')).toMatchObject([
			{ type: "call", callee: { key: "shell" } },
			{ type: "call", callee: { key: "kill" } },
			{ type: "call", callee: { key: "sendkeys" } }
		])
	})
})

describe("macro parser: expressions", () => {
	it("applies VBA precedence and left associativity", () => {
		expect(show(expr("1 + 2 * 3 ^ 2"))).toBe("(1 + (2 * (3 ^ 2)))")
		expect(show(expr("-2 ^ 2"))).toBe("(- (2 ^ 2))")
		expect(show(expr("2 ^ -3 * 4"))).toBe("((2 ^ (- 3)) * 4)")
		expect(show(expr("2 ^ 3 ^ 2"))).toBe("((2 ^ 3) ^ 2)")
		expect(show(expr("a \\ b * c"))).toBe("(a \\ (b * c))")
		expect(show(expr("a Mod b \\ c"))).toBe("(a mod (b \\ c))")
		expect(show(expr("a & b + c"))).toBe("(a & (b + c))")
		expect(show(expr("a = b & c"))).toBe("(a = (b & c))")
		expect(show(expr("Not a = b And c"))).toBe("((not (a = b)) and c)")
		expect(show(expr("a Or b And c Xor d Eqv e Imp f"))).toBe("((((a or (b and c)) xor d) eqv e) imp f)")
		expect(show(expr("a - b - c"))).toBe("((a - b) - c)")
		expect(show(expr('x Like "a*" Or y Is Nothing'))).toBe('((x like "a*") or (y is nothing))')
		expect(show(expr("a <= b <> c"))).toBe("((a <= b) <> c)")
	})

	it("parses primaries and postfix chains", () => {
		expect(show(expr("Me.Items(1).Value"))).toBe("Me.Items(1).Value")
		expect(show(expr("rs!Name"))).toBe("rs!Name")
		expect(show(expr("f(a, , b:=2)"))).toBe("f(a, _, b:=2)")
		expect(show(expr("f()"))).toBe("f()")
		expect(show(expr("TypeOf o Is Collection And True"))).toBe("(TypeOf o Is Collection and true)")
		expect(show(expr("[A1:B2]"))).toBe("A1:B2")
		expect(show(expr("Input(1, #f)"))).toBe("Input(1, #f)")
		expect(show(expr("(a + b) * c"))).toBe("([(a + b)] * c)")
		expect(expr("#1/1/2000#")).toMatchObject({ type: "date", value: 36526 })
		expect(expr("Empty")).toMatchObject({ type: "constant", value: "empty" })
		expect(expr("Null")).toMatchObject({ type: "constant", value: "null" })
		expect(expr("AddressOf Callback")).toMatchObject({ type: "addressOf", name: { key: "callback" } })
		expect(expr("x.End(xlUp).Row")).toMatchObject({
			type: "member",
			key: "row",
			object: { type: "index", target: { type: "member", key: "end" } }
		})
	})

	it("records expression positions", () => {
		const e = expr("a +\tfoo(1)")

		expect(e).toMatchObject({
			type: "binary",
			line: 2,
			col: 7,
			right: { type: "index", line: 2, col: 12, target: { line: 2, col: 9 } }
		})
	})
})

describe("macro parser: errors and caps", () => {
	it("reports positioned syntax errors with the module name", () => {
		expect(parseError("Sub A()\n  x = = 1\nEnd Sub")).toEqual({ module: "Module1", message: "Expected expression", line: 2, col: 7 })
		expect(parseError("Sub A()\n  If x Then\n  End Sub").message).toBe("Unexpected End Sub")
		expect(parseError("Sub A()\nFor i = 1 To 2\nEnd Sub").message).toBe("Unexpected End Sub")
		expect(parseError("Sub A()\nNext\nEnd Sub").message).toBe("Next without For")
		expect(parseError("Sub A()\nLoop\nEnd Sub").message).toBe("Loop without Do")
		expect(parseError("Sub A()\nx = 1").message).toBe("Expected End Sub")
		expect(parseError("x = 1").message).toBe("Invalid outside procedure")
		expect(parseError("Sub A()\nx = #13/45/2020#\nEnd Sub").message).toBe("Invalid date literal")
		expect(parseError("#Else\n").message).toBe("Unexpected directive")
		expect(parseError("#If A Then\nSub X()\n#Else\nEnd Sub\n#End If").message).toBe("Expected End Sub")
	})

	it("caps nesting of parentheses, unary operators and blocks", () => {
		const cap = MACRO_PARSE_LIMITS.nesting

		expect(parseError(`Sub A()\nx = ${"(".repeat(cap)}1${")".repeat(cap)}\nEnd Sub`).message).toBe("Too deeply nested")
		expect(parseError(`Sub A()\nx = ${"-".repeat(cap + 5)}1\nEnd Sub`).message).toBe("Too deeply nested")
		expect(parseError(`Sub A()\nx = ${"Not ".repeat(cap + 5)}1\nEnd Sub`).message).toBe("Too deeply nested")
		expect(parseError(`Sub A()\nx = ${"f(".repeat(cap)}1${")".repeat(cap)}\nEnd Sub`).message).toBe("Too deeply nested")
		expect(parseError(`Sub A()\n${"If a Then\n".repeat(cap)}${"End If\n".repeat(cap)}End Sub`).message).toBe("Too deeply nested")
		expect(parseError(`${"#If a Then\n".repeat(cap + 1)}${"#End If\n".repeat(cap + 1)}`).message).toBe("Too deeply nested")
		expect(parseError(`Sub A()\nx = 1 ${"+ (1 ".repeat(cap)}${")".repeat(cap)}\nEnd Sub`).message).toBe("Too deeply nested")
		// `New` and `AddressOf` reach a fixed-length String type's length expression, which recurses back here.
		expect(parseError(`Sub A()\nx = ${"New String*".repeat(3000)}1\nEnd Sub`).message).toBe("Too deeply nested")
		expect(parseError(`Dim x As String * ${"New String*".repeat(4000)}1`).message).toBe("Too deeply nested")
		expect(parseError(`Sub A()\nx = ${"AddressOf String * ".repeat(3000)}1\nEnd Sub`).message).toBe("Too deeply nested")
		// Well inside the cap parses.
		expect(() =>
			parse(`Sub A()\nx = ${"(".repeat(50)}1${")".repeat(50)}\n${"Do\n".repeat(50)}${"Loop\n".repeat(50)}End Sub`)
		).not.toThrow()
	})

	it("refuses a module over the source cap before lexing", () => {
		const error = parseError(" ".repeat(MACRO_PROJECT_LIMITS.sourcePerModule + 1))

		expect(error).toMatchObject({ message: "Module too large", line: 1, col: 1 })
	})

	it("caps the tokens of a project's modules together", () => {
		const budget = { used: 0 }
		const source = "Sub A()\nx = 1\nEnd Sub"

		expect(parseModule(source, "M", budget).ok).toBe(true)

		const tokens = budget.used

		expect(tokens).toBe(12)
		// A module that does not parse counts as well.
		expect(parseModule("Sub A()\nx = 1\nEnd Sub Sub", "M", budget)).toMatchObject({ ok: false })
		expect(budget.used).toBeGreaterThan(tokens * 2 - 2)

		budget.used = MACRO_PARSE_LIMITS.tokensPerProject - tokens
		expect(parseModule(source, "M", budget).ok).toBe(true)
		expect(parseModule(`\n${source}`, "Next", budget)).toEqual({
			ok: false,
			error: { module: "Next", message: "Module too large", line: 2, col: 1 }
		})
		expect(parseModule(source, "M", budget).ok).toBe(false)
		// A module on its own has the whole budget.
		expect(parseModule(source, "M").ok).toBe(true)
	})

	it("parses a long flat expression without deep recursion", () => {
		const terms = Array.from({ length: 5000 }, (_, i) => `a${i}`).join(" + ")
		const statement = only(`x = ${terms}`)

		expect(statement.type).toBe("assign")
	})
})
