import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { docxOutline } from "../core/docx/paged/queries"
import { readRtf } from "../core/rtf/index"
import { pagedEditor, settleAll } from "./pagedFixtures"
import { latin1 } from "./rtfLatin1"
import { editRtf, saveRtf } from "./rtfWriteFixtures"
import { cpuMs } from "./timing"

// An RTF style definition is whole (RTF 1.9.1: a style lists its formatting; \sbasedonN names the style it came
// from): what it leaves at the RTF default stays at that default in the docx style, though its w:basedOn sets it.
// A character style adds to the text's formatting (\additive), so it is written as it is.

async function styles(rtf: string): Promise<Map<string, string>> {
	const result = await readRtf(latin1(rtf))

	if (!result.ok) throw new Error(result.reason)

	const xml = strFromU8(unzipSync(result.docx)["word/styles.xml"] as Uint8Array)
	const out = new Map<string, string>()

	for (const match of xml.matchAll(/<w:style [^>]*w:styleId="([^"]*)"[^>]*>(.*?)<\/w:style>/gu)) out.set(match[1] ?? "", match[2] ?? "")

	return out
}

const SHEET =
	"{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}{\\stylesheet" +
	"{\\ql \\li0\\ri0\\fi-720\\sa200\\sl276\\slmult1\\fs22\\b Normal;}" +
	"{\\s21\\qr \\li0\\ri0\\fs22\\sbasedon0 footer;}" +
	"{\\s22\\ql \\li0\\ri0\\sa120\\fs20\\b\\sbasedon0 Strong;}" +
	"{\\*\\cs10 \\additive Default Paragraph Font;}" +
	"{\\*\\cs15 \\additive \\super\\sbasedon10 footnote reference;}}" +
	"\\pard\\plain\\s21 text\\par}"

// `count` paragraph styles: style k's formatting words and the style it is based on.
function sheet(count: number, style: (k: number) => string): string {
	return `{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}{\\stylesheet${Array.from({ length: count }, (_, k) => `{\\s${k}${style(k)} Style${k};}`).join("")}}\\pard\\plain\\s1 text\\par}`
}

// Each style's name and what it writes after it, by name.
function byName(all: ReadonlyMap<string, string>): Map<string, string> {
	return new Map([...all.values()].map(xml => [/<w:name w:val="([^"]*)"/u.exec(xml)?.[1] ?? "", xml]))
}

describe("RTF reader: styles", () => {
	it("writes what a style leaves at the RTF default though its base sets it", async () => {
		const all = await styles(SHEET)
		const footer = [...all.entries()].find(([, xml]) => xml.includes('w:val="footer"'))?.[1] ?? ""

		expect(footer).toContain('<w:spacing w:after="0" w:line="240" w:lineRule="auto"/>')
		expect(footer).toContain('<w:ind w:left="0" w:right="0" w:firstLine="0"/>')
		expect(footer).toContain('<w:b w:val="0"/>')
	})

	it("adds nothing a style sets itself, or a base leaves at the default", async () => {
		const all = await styles(SHEET)
		const strong = [...all.entries()].find(([, xml]) => xml.includes('w:val="Strong"'))?.[1] ?? ""

		expect(strong).toContain('<w:spacing w:after="120" w:line="240" w:lineRule="auto"/>')
		expect(strong).not.toContain('w:b w:val="0"')
		expect(strong).not.toContain("w:before")
	})

	it("writes a character style as it is", async () => {
		const all = await styles(SHEET)
		const reference = [...all.entries()].find(([, xml]) => xml.includes('w:val="footnote reference"'))?.[1] ?? ""

		expect(reference).toContain('<w:vertAlign w:val="superscript"/>')
		expect(reference).not.toContain("<w:sz ")
	})
	it("takes each value from the nearest base that sets it, the default included", async () => {
		const all = byName(
			await styles(sheet(4, k => ["\\sa200\\b\\qr\\ul", "\\sbasedon0\\sa0\\b0", "\\sbasedon1", "\\sbasedon2\\ql"][k] ?? ""))
		)

		// Style1 sets both back to the default: the styles on it have nothing to write of them.
		expect(all.get("Style2")).not.toContain("w:after")
		expect(all.get("Style2")).not.toContain("<w:b ")
		expect(all.get("Style2")).toContain('<w:jc w:val="left"/>')
		expect(all.get("Style2")).toContain('<w:u w:val="none"/>')
		expect(all.get("Style3")).toContain('<w:u w:val="none"/>')
	})

	it("writes the defaults a style leaves over a heading's outline level, pagination, colour and text effects", async () => {
		// Every entry of the colour table is a colour: none stands for the automatic one.
		const table = "{\\colortbl\\red0\\green0\\blue255;\\red255\\green0\\blue0;}"
		const words = [
			"",
			"\\sbasedon0\\keepn\\keep\\pagebb\\contextualspace\\outlinelevel0\\cf1\\expndtw20\\up4\\super",
			"\\sbasedon1",
			"\\sbasedon1\\keepn\\outlinelevel1\\cf0\\sub",
			"\\sbasedon0"
		]
		const all = byName(await styles(sheet(words.length, k => words[k] ?? "").replace("{\\stylesheet", () => `${table}{\\stylesheet`)))
		const off = [
			'<w:keepNext w:val="0"/>',
			'<w:keepLines w:val="0"/>',
			'<w:pageBreakBefore w:val="0"/>',
			'<w:contextualSpacing w:val="0"/>',
			'<w:outlineLvl w:val="9"/>',
			'<w:color w:val="auto"/>',
			'<w:spacing w:val="0"/>',
			'<w:position w:val="0"/>',
			'<w:vertAlign w:val="baseline"/>'
		]
		const set = (name: string): string[] => off.filter(markup => all.get(name)?.includes(markup) === true)

		expect(set("Style1")).toEqual([])
		expect(set("Style2")).toEqual(off)
		// Its own values stay, a colour of the table's first entry included.
		expect(set("Style3")).toEqual([off[1], off[2], off[3], off[6], off[7]])
		expect(all.get("Style3")).toContain('<w:color w:val="0000FF"/>')
		expect(all.get("Style3")).toContain('<w:outlineLvl w:val="1"/>')
		// The base leaves them all at the default.
		expect(all.get("Style4")).toBe('<w:name w:val="Style4"/><w:basedOn w:val="Normal"/>')
	})

	it("keeps text in a style without an outline level, based on a heading, out of the outline", async () => {
		const result = await readRtf(
			latin1(
				"{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}{\\stylesheet{\\s0 Normal;}" +
					"{\\s1\\keepn\\outlinelevel0\\b\\sbasedon0 heading 1;}{\\s2\\sbasedon1 Body lead;}}" +
					"\\pard\\plain\\s1\\keepn\\outlinelevel0\\b Head\\par\\pard\\plain\\s2 body text\\par}"
			)
		)

		if (!result.ok) throw new Error(result.reason)

		const { editor } = await pagedEditor(result.docx)

		await settleAll(editor)
		expect(docxOutline(editor).entries.map(entry => [entry.level, entry.text])).toEqual([[0, "Head"]])
		editor.dispose()
	})

	it("saves a new style based on one that leaves its base's paragraph formatting", async () => {
		const toggles = ["keepn", "keep", "pagebb", "contextualspace"]
		const words = toggles.map(word => `\\${word}`).join("")
		const entryOf = async (basedOn: string): Promise<string> => {
			const editing = await editRtf(
				latin1(
					"{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}{\\colortbl\\red0\\green0\\blue255;\\red255\\green0\\blue0;}{\\stylesheet{\\s0 Normal;}" +
						`{\\s1${words}\\outlinelevel0\\cf1\\expndtw20\\up4\\super\\b\\sbasedon0 heading 1;}` +
						`{\\s2\\sbasedon1 Body lead;}{\\s3${words}\\sbasedon2 Sub lead;}}\\pard\\plain\\s2 body text\\par}`
				)
			)

			expect(
				await editing.editor.execute({ type: "style.create", kind: "paragraph", name: "New lead", definition: { basedOn } })
			).toBe(true)

			return /\{\\s4[^}]*New lead;\}/u.exec(strFromU8((await saveRtf(editing)).bytes, true))?.[0] ?? ""
		}
		const written = (entry: string): string[] => toggles.filter(word => new RegExp(`\\\\${word}(?![a-z0-9])`, "u").test(entry))

		// Paragraph toggles have no off word: the entry leaves them out, those a later style turns on again apart.
		const off = await entryOf("Bodylead")

		expect(off).toContain("\\sbasedon2")
		expect(written(off)).toEqual([])

		const on = await entryOf("Sublead")

		expect(on).toContain("\\sbasedon3")
		expect(written(on)).toEqual(toggles)
	})

	it("completes the styles of a cycle, and those based on one, from every member", async () => {
		// 0 -> 1 -> 2 -> 3 -> 0, with 4 based on 2 and 5 on 4.
		const words = ["\\sbasedon1\\b", "\\sbasedon2\\sa200", "\\sbasedon3", "\\sbasedon0\\qr", "\\sbasedon2", "\\sbasedon4\\sa120"]
		const all = byName(await styles(sheet(words.length, k => words[k] ?? "")))
		const off = '<w:b w:val="0"/>'
		const none = 'w:after="0"'
		const left = '<w:jc w:val="left"/>'
		const set = (name: string): boolean[] => [off, none, left].map(markup => all.get(name)?.includes(markup) === true)

		expect(set("Style0")).toEqual([false, true, true])
		expect(set("Style1")).toEqual([true, false, true])
		expect(set("Style2")).toEqual([true, true, true])
		expect(set("Style3")).toEqual([true, true, false])
		expect(set("Style4")).toEqual([true, true, true])
		expect(set("Style5")).toEqual([true, false, true])
	})

	it("writes a long chain and a long cycle in about the time of as many styles on one base", async () => {
		const count = 2500
		const timed = async (style: (k: number) => string): Promise<{ all: Map<string, string>; ms: number }> => {
			const rtf = sheet(count, style)
			const started = cpuMs()
			const all = byName(await styles(rtf))

			return { all, ms: cpuMs() - started }
		}
		const flat = await timed(k => (k === 0 ? "\\sa200" : "\\sbasedon0"))
		const chain = await timed(k => (k === 0 ? "\\sa200" : `\\sbasedon${k - 1}`))
		const cycle = await timed(k => `\\sbasedon${(k + 1) % count}${k === 0 ? "\\sa200" : ""}`)

		for (const { all } of [flat, chain, cycle]) {
			for (const k of [1, count / 2, count - 1]) expect(all.get(`Style${k}`)).toContain('w:after="0"')
		}

		// Walked anew for each style, the chain took some thirty times as long.
		expect(chain.ms).toBeLessThan(flat.ms * 8)
		expect(cycle.ms).toBeLessThan(flat.ms * 8)
	})
})
