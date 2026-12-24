import { describe, expect, it } from "vitest"
import { parseModule } from "../../core/macros/lang/parser"
import { budget } from "../timing"

// Mutated VBA modules (character edits, token splices, duplicated and deleted spans, deep nesting, continuation and
// directive storms): the parser answers each with a module or a positioned syntax error, never a throw, and within
// a time bound.

const MUTANTS = Number(process.env["FILEN_OFFICE_MACRO_PARSE_FUZZ"] || "4000")
const SEED = Number(process.env["FILEN_OFFICE_MACRO_PARSE_FUZZ_SEED"] || "1017")
// Per mutant; typical is well under 1 ms.
const BOUND_MS = 250

class Random {
	private state: number

	constructor(seed: number) {
		this.state = seed || 1
	}

	next(): number {
		this.state ^= this.state << 13
		this.state ^= this.state >>> 17
		this.state ^= this.state << 5

		return this.state >>> 0
	}

	below(limit: number): number {
		return limit <= 0 ? 0 : this.next() % limit
	}

	pick<T>(items: readonly T[]): T {
		return items[this.below(items.length)] as T
	}
}

const SEEDS = [
	[
		"Option Explicit",
		"Private Type Rec: a As Long: b(1 To 3) As String * 4: End Type",
		"Public Enum E: [_x] = 1: y: End Enum",
		'#If VBA7 Then\nPrivate Declare PtrSafe Function F Lib "k" (ByVal x As LongPtr) As Long\n#Else\nPrivate x As Long\n#End If',
		"Public Function Calc&(ByVal a As Long, Optional b As Variant = 2, ParamArray r()) As Long",
		"    On Error GoTo fail",
		"    Dim i As Long, s$, d As New Collection",
		"    For i = 1 To 10 Step 2: s = s & Chr$(i + 64): Next i",
		"    For Each v In Array(1, 2, 3)",
		'        If v > 1 Then Debug.Print v; "x", Else Debug.Print "y"',
		"    Next",
		"    Select Case a",
		"        Case 1, 2 To 3, Is > 10: Calc = 1",
		"        Case Else: Calc = -2 ^ 2",
		"    End Select",
		"    Do While a > 0: a = a \\ 2: Loop",
		'    With d: .Add 1, key:="k": End With',
		'    Mid$(s, 1, 1) = "Z"',
		"    ReDim Preserve arr(1 To a, 0 To 1)",
		"    Exit Function",
		"fail:",
		"    Resume Next",
		"End Function"
	].join("\r\n"),
	[
		"Sub Worker()",
		"10  x = #1/2/2020 10:30:00 PM# + &HFF& + 1.5E3",
		'    Set o = CreateObject("Scripting.Dictionary")',
		'    o("a") = TypeOf o Is Object And Not x Like "a*"',
		'    Open "f" For Output As #1: Print #1, x: Close #1',
		"    If x Then 10 Else GoTo 20",
		"20  While x: x = x - 1: Wend",
		'    Call ws.Range("A1").Offset(1, 0).Select',
		"    rs!Name = [A1].Value",
		"    Foo (x), y",
		"    MsgBox _",
		'        "hello" & _',
		'        "world"',
		"End Sub",
		"Property Get Item(ByVal k) As Variant: Item = k: End Property"
	].join("\n")
]

const SPLICES = [
	"(",
	")",
	"((((",
	"))))",
	" _\n",
	" _\r\n",
	"&_\n",
	"\n",
	":",
	":=",
	"#",
	"#If x Then\n",
	"#Else\n",
	"#End If\n",
	'"',
	"'",
	"Rem ",
	"[",
	"]",
	"[a b]",
	"&H",
	"&HFFFFFFFFFFFFFFFFFF^",
	"#1/1/2020#",
	"#13/13/2020#",
	" If x Then ",
	" Else ",
	" End If\n",
	"End Sub\n",
	"Sub X()\n",
	" Next ",
	" Next i, j, k",
	" For i = 1 To 2\n",
	" Do\n",
	" Loop\n",
	" Select Case x\n",
	" Case ",
	" With x\n",
	" End With\n",
	" Not ",
	" - ",
	" ^ ",
	" Mod ",
	" Is ",
	" Like ",
	" TypeOf ",
	" New ",
	" Set ",
	" Me.",
	" .",
	"!",
	"Print #",
	"Line Input #",
	' Declare Sub A Lib "x" ',
	"\u0000",
	"‮",
	"__proto__",
	"constructor",
	"[__proto__]",
	"x%",
	"y&(",
	"1e999",
	"40000%",
	"ByVal ",
	'Attribute VB_Name = "x"\n',
	"Option Base 1\n",
	"DefInt A-Z\n",
	"On Error GoTo -1\n",
	"Resume ",
	"GoSub ",
	"ReDim ",
	"ReDim a(1).b(",
	"Mid(s, 1) = "
]

// Openers repeated by the nesting storms.
const STORMS = ["(", "f(", "-", "Not ", "If x Then\n", "Do\n", "#If a Then\n", " _\n", "New String * ", "AddressOf String*", "TypeOf "]

function mutate(source: string, random: Random): string {
	let out = source
	const edits = 1 + random.below(6)

	for (let e = 0; e < edits; e++) {
		const at = random.below(out.length + 1)

		switch (random.below(7)) {
			case 0: {
				// Replace one character with a random code unit.
				const code = random.below(4) === 0 ? random.below(0x10000) : 0x20 + random.below(0x5f)

				out = out.slice(0, at) + String.fromCharCode(code) + out.slice(at + 1)
				break
			}
			case 1:
				out = out.slice(0, at) + random.pick(SPLICES) + out.slice(at)
				break
			case 2:
				out = out.slice(0, at) + out.slice(at + 1 + random.below(40))
				break
			case 3: {
				const length = 1 + random.below(200)

				out = out.slice(0, at) + out.slice(at, at + length).repeat(1 + random.below(8)) + out.slice(at)
				break
			}
			case 4: {
				// A nesting storm around a spot.
				const depth = 1 + random.below(400)
				const open = random.pick(STORMS)

				out = out.slice(0, at) + open.repeat(depth) + out.slice(at)
				break
			}
			case 5:
				out = out.slice(0, at) + out.slice(at, at + random.below(20)).toUpperCase() + out.slice(at + random.below(20))
				break
			default: {
				const other = random.pick(SEEDS)
				const from = random.below(other.length)

				out = out.slice(0, at) + other.slice(from, from + 1 + random.below(300)) + out.slice(at)
			}
		}
	}

	return out
}

describe("macro parser fuzz", () => {
	it("parses the seeds", () => {
		for (const seed of SEEDS) {
			const result = parseModule(seed, "Seed")

			expect(result.ok ? "ok" : `${result.error.message} at ${result.error.line}:${result.error.col}`).toBe("ok")
		}
	})

	it(
		"answers every mutant with a module or a positioned syntax error",
		() => {
			const random = new Random(SEED)
			let failures = 0

			for (let k = 0; k < MUTANTS; k++) {
				const source = mutate(random.pick(SEEDS), random)
				const started = performance.now()
				let result: ReturnType<typeof parseModule>

				try {
					result = parseModule(source, "Fuzz")
				} catch (error) {
					throw new Error(`mutant ${k} threw: ${String(error)}\n${JSON.stringify(source.slice(0, 2000))}`, { cause: error })
				}

				const elapsed = performance.now() - started

				expect(elapsed, `mutant ${k}`).toBeLessThan(budget(BOUND_MS))

				if (!result.ok) {
					failures++

					const lines = source.split(/\r\n|\r|\n/).length

					expect(result.error.module).toBe("Fuzz")
					expect(result.error.line).toBeGreaterThanOrEqual(1)
					expect(result.error.line).toBeLessThanOrEqual(lines)
					expect(result.error.col).toBeGreaterThanOrEqual(1)
					expect(result.error.message.length).toBeGreaterThan(0)
				}
			}

			// Most mutants break the syntax; some stay valid. Both paths must have run.
			expect(failures).toBeGreaterThan(0)
			expect(failures).toBeLessThan(MUTANTS)
		},
		budget(60_000)
	)

	it("answers deep nesting storms of every opener without a stack overflow", () => {
		for (const open of STORMS) {
			for (const at of ["x = ", "Dim x As String * "]) {
				const source = `Sub A()\n${at}${open.repeat(5000)}1\nEnd Sub`

				expect(() => parseModule(source, "Storm"), JSON.stringify(open)).not.toThrow()
				expect(parseModule(source, "Storm").ok, JSON.stringify(open)).toBe(false)
			}
		}
	})

	it("never echoes source text in error messages", () => {
		const secret = "Zq9SecretName"
		const samples = [`Sub A()\n${secret} = = 1\nEnd Sub`, `Sub ${secret}(\nEnd Sub`, `${secret} ${secret}`, `Sub A()\nEnd ${secret}`]

		for (const sample of samples) {
			const result = parseModule(sample, "M")

			expect(result.ok).toBe(false)

			if (!result.ok) {
				expect(result.error.message).not.toContain(secret)
			}
		}
	})
})
