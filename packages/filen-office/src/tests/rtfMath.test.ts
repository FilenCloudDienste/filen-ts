import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { ommlToLatex } from "../core/math/toLatex"
import { readRtf, type RtfReadResult } from "../core/rtf/index"
import { NodeKind, parseXml, type XmlDocument } from "../core/xml/index"
import { budget, cpuMs } from "./timing"
import { latin1 } from "./rtfLatin1"

// RTF equations (RTF 1.9.1 "Math": \mmath, \moMath and the \m words naming Office Math elements) read as the Office
// Math Word opens them as, their groups kept in the source.

async function read(rtf: string): Promise<RtfReadResult> {
	const result = await readRtf(latin1(rtf))

	if (!result.ok) throw new Error(result.reason)

	return result
}

function documentXml(result: RtfReadResult): string {
	return strFromU8(unzipSync(result.docx)["word/document.xml"] ?? new Uint8Array())
}

// The LaTeX of each top-level equation of the document.
function equations(xml: string): string[] {
	const document: XmlDocument = parseXml(new TextEncoder().encode(xml))
	const out: string[] = []

	for (let node = 0; node < document.count; node++) {
		if (document.kinds[node] !== NodeKind.Element) continue

		const local = document.localName(node)

		if (local !== "oMathPara" && local !== "oMath") continue
		if (local === "oMath" && document.localName(document.parent(node)) === "oMathPara") continue

		out.push(ommlToLatex(document, node).latex)
	}

	return out
}

const HEADER = "{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Times;}{\\f34 Cambria Math;}}"
// As Word writes them: \* before each element, runs in \mr with their character properties.
const FRACTION =
	"{\\mmath{\\*\\moMathPara{\\*\\moMath{\\*\\mf{\\*\\mfPr{\\mctrlPr\\i\\f34 }}{\\*\\mnum{\\mr\\i\\f34 a}}{\\*\\mden{\\mr\\i\\f34 b}}}}}}"
const SCRIPTS =
	"{\\mmath{\\*\\moMath{\\*\\msSup{\\*\\msSupPr{\\mctrlPr\\i\\f34 }}{\\*\\me{\\mr\\i\\f34 x}}{\\*\\msup{\\mr\\i\\f34 2}}}" +
	"{\\mr\\f34 +}{\\*\\msSub{\\*\\me{\\mr\\i\\f34 y}}{\\*\\msub{\\mr\\i\\f34 1}}}}}"
const DELIMITED =
	"{\\mmath{\\*\\moMath{\\*\\md{\\*\\mdPr{\\mbegChr [}{\\mendChr ]}}{\\*\\me{\\*\\mrad{\\*\\mradPr{\\mdegHide on}}{\\*\\mdeg}{\\*\\me{\\mr\\i\\f34 z}}}}}}}"

describe("RTF equations", () => {
	it("reads a display fraction as an m:oMathPara between the paragraph's text, kept in the source", async () => {
		const result = await read(`${HEADER}\\pard\\plain Before ${FRACTION} after\\par}`)
		const xml = documentXml(result)

		expect(equations(xml)).toEqual(["\\frac{a}{b}"])
		expect(xml).toMatch(/<w:t xml:space="preserve">Before <\/w:t><\/w:r><m:oMathPara xmlns:m="[^"]+"><m:oMath><m:f>/u)
		// The run keeps its character properties (Word writes w:rPr in math runs).
		expect(xml).toContain('<m:r><w:rPr><w:rFonts w:ascii="Cambria Math"')
		expect(result.undrawn).toBe(0)

		const math = result.preserved.filter(entry => entry.kind === "math")
		const source = strFromU8(latin1(`${HEADER}\\pard\\plain Before ${FRACTION} after\\par}`))

		expect(math.map(entry => source.slice(entry.start, entry.end))).toEqual([FRACTION])
		// The equation's group lies inside its paragraph's source range.
		expect(result.paragraphs[0]?.start).toBeLessThanOrEqual(math[0]?.start ?? -1)
	})

	it("reads scripts, runs between objects, delimiters with their characters and a radical's hidden degree", async () => {
		const xml = documentXml(await read(`${HEADER}\\pard ${SCRIPTS}\\par\\pard ${DELIMITED}\\par}`))

		expect(equations(xml)).toEqual(["x^2+y_1", "\\left[\\sqrt{z}\\right]"])
		expect(xml).toContain('<m:begChr m:val="["/><m:endChr m:val="]"/>')
		expect(xml).toContain('<m:degHide m:val="on"/>')
	})

	it("reads \\u characters in runs, a property given as a parameter and text outside runs", async () => {
		const xml = documentXml(
			await read(
				`${HEADER}\\pard {\\mmath{\\*\\moMath{\\*\\mnary{\\*\\mnaryPr{\\mchr \\u8721\\'3f}\\msubHide1}{\\*\\msub}{\\*\\msup{\\mr n}}{\\*\\me{\\mr\\i k}}}}}\\par` +
					"\\pard {\\*\\moMath{\\*\\mf{\\*\\mnum 1}{\\*\\mden 2}}}\\par}"
			)
		)

		expect(xml).toContain('<m:chr m:val="∑"/><m:subHide m:val="on"/>')
		expect(equations(xml)).toEqual(["\\sum^n k", "\\frac{1}{2}"])
	})

	it("reads a run's own property words as its m:rPr, first in the run", async () => {
		const cases: readonly (readonly [run: string, latex: string, properties: string])[] = [
			["{\\mr \\mnor if x}", "\\text{if x}", "<m:nor/>"],
			["{\\f34 {\\mr\\mscr0\\msty0 kg}}", "\\mathrm{kg}", '<m:sty m:val="p"/>'],
			["{\\mr\\mscr0\\msty1\\b v}", "\\mathbf{v}", '<m:sty m:val="b"/>'],
			["{\\mr\\mscr1\\msty2 R}", "\\mathcal{R}", '<m:scr m:val="script"/>'],
			["{\\mr\\mscr2\\msty2 R}", "\\mathfrak{R}", '<m:scr m:val="fraktur"/>'],
			["{\\mr\\mscr3\\msty2 R}", "\\mathbb{R}", '<m:scr m:val="double-struck"/>'],
			["{\\mr\\mscr4\\msty0 R}", "\\mathsf{R}", '<m:scr m:val="sans-serif"/><m:sty m:val="p"/>'],
			["{\\mr\\mscr5\\msty0 R}", "\\mathtt{R}", '<m:scr m:val="monospace"/><m:sty m:val="p"/>']
		]
		const xml = documentXml(await read(`${HEADER}${cases.map(([run]) => `\\pard {\\mmath{\\*\\moMath${run}}}\\par`).join("")}}`))

		expect(equations(xml)).toEqual(cases.map(([, latex]) => latex))
		expect([...xml.matchAll(/<m:r><m:rPr>(.*?)<\/m:rPr>(?:<w:rPr>.*?<\/w:rPr>)?<m:t /gu)].map(match => match[1])).toEqual(
			cases.map(([, , properties]) => properties)
		)
	})

	it("writes a run's properties in the schema's order, once, and none for the defaults", async () => {
		const run = async (rtf: string): Promise<string> => {
			const xml = documentXml(await read(`${HEADER}\\pard {\\mmath{\\*\\moMath${rtf}}}\\par}`))

			return /<m:r>.*<\/m:r>/u.exec(xml)?.[0].replace(/<w:rPr>.*?<\/w:rPr>/gu, "") ?? ""
		}
		const x = '<m:t xml:space="preserve">x</m:t></m:r>'

		expect(await run("{\\mr\\mscr0\\msty2 x}")).toBe(`<m:r>${x}`)
		expect(await run("{\\mr\\mnor0\\mlit0\\maln0 x}")).toBe(`<m:r>${x}`)
		expect(await run("{\\mr\\mscr0\\msty3 x}")).toBe(`<m:r><m:rPr><m:sty m:val="bi"/></m:rPr>${x}`)
		expect(await run("{\\mr\\msty9\\mscr9 x}")).toBe(`<m:r>${x}`)
		expect(await run("{\\mr\\maln\\mbrk2\\msty1\\mscr3\\mlit x}")).toBe(
			`<m:r><m:rPr><m:lit/><m:scr m:val="double-struck"/><m:sty m:val="b"/><m:brk m:alnAt="2"/><m:aln/></m:rPr>${x}`
		)
		expect(await run("{\\mr\\mbrk0\\msty0\\mnor x}")).toBe(`<m:r><m:rPr><m:nor/><m:brk/></m:rPr>${x}`)
		// A property as a group of its own.
		expect(await run("{\\mr\\mscr3{\\mlit on}x}")).toBe(`<m:r><m:rPr><m:lit m:val="on"/><m:scr m:val="double-struck"/></m:rPr>${x}`)
		// The run's m:rPr group is the only one.
		expect(await run("{\\mr{\\*\\mrPr{\\mscr fraktur}{\\msty0}}\\mnor x}")).toBe(
			`<m:r><m:rPr><m:scr m:val="fraktur"/><m:sty m:val="p"/></m:rPr>${x}`
		)
		expect(await run("{\\mr\\mnor{\\*\\mrPr{\\msty p}}x}")).toBe(`<m:r><m:rPr><m:sty m:val="p"/></m:rPr>${x}`)
	})

	it("writes a style or script only among a run's properties", async () => {
		const xml = documentXml(
			await read(
				`${HEADER}\\pard {\\mmath{\\*\\moMath{\\f34\\mr\\mscr0\\msty2 x}{\\*\\mf{\\*\\mnum\\mscr3\\msty0{\\mr 1}}{\\*\\mden{\\mr 2}}}}}\\par}`
			)
		)

		expect(xml).not.toMatch(/<m:(?:scr|sty)\b/u)
		expect(equations(xml)).toEqual(["x\\frac{1}{2}"])
		// As words of the run's own m:rPr group.
		expect(documentXml(await read(`${HEADER}\\pard {\\mmath{\\*\\moMath{\\mr{\\*\\mrPr\\mscr3\\msty0}R}}}\\par}`))).toContain(
			'<m:r><m:rPr><m:scr m:val="double-struck"/><m:sty m:val="p"/></m:rPr>'
		)
	})

	it("skips a fallback picture and unknown groups inside an equation", async () => {
		const result = await read(
			`${HEADER}\\pard {\\mmath{\\*\\mmathPict{\\pict\\pngblip 00}}{\\*\\moMath{\\*\\mmystery{\\mr q}}{\\mr\\i w}}}\\par}`
		)
		const xml = documentXml(result)

		expect(equations(xml)).toEqual(["w"])
		expect(xml).not.toContain("<w:drawing>")
		expect(result.preserved.map(entry => entry.kind)).toEqual(["math"])
	})

	it("shows no equation where no text shows: a field's instruction keeps it in the source only", async () => {
		const inField = await read(`${HEADER}\\pard {\\field{\\*\\fldinst {\\mmath{\\*\\moMath{\\mr x}}}}{\\fldrslt R}}\\par}`)

		expect(inField.undrawn).toBe(0)
		expect(inField.preserved.map(entry => entry.kind)).toEqual(["math"])
		expect(documentXml(inField)).not.toContain("<m:oMath")
	})

	it("reads many equations in time linear in their count", async () => {
		const one = `\\pard ${FRACTION}${SCRIPTS}\\par`
		// The least CPU time of a few reads.
		const spent = async (count: number): Promise<number> => {
			const rtf = `${HEADER}${one.repeat(count)}}`
			let least = Infinity

			for (let run = 0; run < 3; run++) {
				const start = cpuMs()

				await read(rtf)
				least = Math.min(least, cpuMs() - start)
			}

			return least
		}
		const small = await spent(300)
		const large = await spent(3000)

		// Ten times the equations: well under a hundred times the time.
		expect(large).toBeLessThan(budget(Math.max(small, 1) * 30))
		expect(large).toBeLessThan(budget(1500))
	})
})
