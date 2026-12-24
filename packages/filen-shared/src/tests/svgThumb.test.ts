import { describe, expect, it } from "vitest"
import { prepareSvgAtSize, prepareSvgThumb, type SvgThumbSource } from "@filen/shared/svgThumb"

const MAX = 384

function prepared(text: string): Extract<SvgThumbSource, { type: "ok" }> {
	const result = prepareSvgThumb(text, MAX)

	if (result.type !== "ok") {
		throw new Error(`expected a prepared svg, got ${result.reason}`)
	}

	return result
}

function rootTag(markup: string): string {
	const start = markup.indexOf("<svg")

	return markup.slice(start, markup.indexOf(">", start) + 1)
}

describe("prepareSvgThumb — sizing", () => {
	it("sizes the long side to the thumbnail from the viewBox, keeping its aspect", () => {
		expect(prepared('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"></svg>')).toMatchObject({ width: 384, height: 192 })
		expect(prepared('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0,0,50,100"/>')).toMatchObject({ width: 192, height: 384 })
	})

	it("scales a small icon up: a vector loses nothing", () => {
		expect(prepared('<svg viewBox="0 0 16 16"/>')).toMatchObject({ width: 384, height: 384 })
	})

	it("replaces the declared width and height, keeping every other attribute", () => {
		const tag = rootTag(prepared('<svg class="a" width="16px" height="8" stroke-width="2" viewBox="0 0 16 8"><g/></svg>').markup)

		expect(tag).toContain('class="a"')
		expect(tag).toContain('stroke-width="2"')
		expect(tag).toContain('width="384"')
		expect(tag).toContain('height="192"')
		expect(tag).not.toContain("16px")
	})

	it("derives a viewBox from a declared size, so the drawing scales with the new size", () => {
		const result = prepared('<svg width="40" height="20"><rect/></svg>')

		expect(result).toMatchObject({ width: 384, height: 192 })
		expect(rootTag(result.markup)).toContain('viewBox="0 0 40 20"')
	})

	it("replaces an unusable viewBox with the derived one rather than adding a second", () => {
		const tag = rootTag(prepared('<svg viewBox="0 0 0 0" width="40" height="20"/>').markup)

		expect(tag.match(/viewBox=/g)).toHaveLength(1)
		expect(tag).toContain('viewBox="0 0 40 20"')
	})

	it("falls back to a square when the drawing states no extent", () => {
		expect(prepared('<svg width="100%" height="100%"></svg>')).toMatchObject({ width: 384, height: 384 })
	})

	it("adds the SVG namespace when the root lacks it, and keeps it when present", () => {
		expect(rootTag(prepared("<svg></svg>").markup)).toContain('xmlns="http://www.w3.org/2000/svg"')
		expect(rootTag(prepared('<svg xmlns="http://www.w3.org/2000/svg"></svg>').markup).match(/xmlns=/g)).toHaveLength(1)
	})

	it("reads through a prolog and a quoted '>' inside the root tag, leaving the body untouched", () => {
		const body = "<text>a &gt; b</text></svg>"
		const result = prepared(`\uFEFF<?xml version="1.0"?>\n<!-- made by hand -->\n<svg data-x="1>0" viewBox="0 0 10 10">${body}`)

		expect(result.markup.endsWith(body)).toBe(true)
		expect(rootTag(result.markup)).toContain('data-x="1')
	})

	it("starts the markup with one byte order mark, so no declared encoding makes it read differently", () => {
		const declared = '<?xml version="1.0" encoding="ISO-2022-JP"?><svg viewBox="0 0 1 1"/>'

		for (const text of [declared, `\uFEFF${declared}`]) {
			expect(prepared(text).markup).toMatch(/^\uFEFF<\?xml /)
		}
	})

	it("keeps a self-closing root self-closing", () => {
		expect(prepared('<svg viewBox="0 0 1 1"/>').markup.endsWith("/>")).toBe(true)
	})
})

describe("prepareSvgAtSize", () => {
	function atSize(text: string, size: { width: number; height: number }, natural = size): string {
		const result = prepareSvgAtSize(text, size, natural)

		if (result.type !== "ok") {
			throw new Error(`expected a prepared svg, got ${result.reason}`)
		}

		expect({ width: result.width, height: result.height }).toEqual(size)

		return rootTag(result.markup)
	}

	it("takes the size asked for whatever the viewBox's aspect, which stays as it is with its alignment", () => {
		const tag = atSize('<svg width="400" height="100" viewBox="0 0 100 100" preserveAspectRatio="xMinYMin meet"/>', {
			width: 400,
			height: 100
		})

		expect(tag).toContain('width="400" height="100"')
		expect(tag.match(/width=/g)).toHaveLength(1)
		expect(tag.match(/viewBox=/g)).toHaveLength(1)
		expect(tag).toContain('viewBox="0 0 100 100"')
		expect(tag).toContain('preserveAspectRatio="xMinYMin meet"')
	})

	it("gives a drawing without a viewBox one of its natural size, whatever units it is declared in", () => {
		expect(atSize('<svg width="100mm" height="50mm"/>', { width: 378, height: 189 })).toContain('viewBox="0 0 378 189"')
		expect(atSize("<svg/>", { width: 300, height: 150 })).toContain('viewBox="0 0 300 150"')
	})

	it("scales a drawing without a viewBox down whole", () => {
		const tag = atSize('<svg width="10000" height="8000"/>', { width: 5000, height: 4000 }, { width: 10_000, height: 8000 })

		expect(tag).toContain('width="5000" height="4000"')
		expect(tag).toContain('viewBox="0 0 10000 8000"')
	})

	it("replaces an unusable viewBox rather than adding a second", () => {
		const tag = atSize('<svg viewBox="0 0 0 0" width="40" height="20"/>', { width: 40, height: 20 })

		expect(tag.match(/viewBox=/g)).toHaveLength(1)
		expect(tag).toContain('viewBox="0 0 40 20"')
	})

	it("refuses what a thumbnail refuses", () => {
		const size = { width: 10, height: 10 }
		const bomb = '<!DOCTYPE svg [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]><svg>&b;</svg>'

		expect(prepareSvgAtSize(bomb, size, size)).toEqual({ type: "rejected", reason: "unsupported" })
		expect(prepareSvgAtSize("<html></html>", size, size)).toEqual({ type: "rejected", reason: "unsupported" })
		expect(prepareSvgAtSize('<svg viewBox="0 0 1 1', size, size)).toEqual({ type: "rejected", reason: "corrupt" })
	})
})

describe("prepareSvgThumb — refusals", () => {
	it("refuses a root that is not <svg>", () => {
		expect(prepareSvgThumb("<html></html>", MAX)).toEqual({ type: "rejected", reason: "unsupported" })
		expect(prepareSvgThumb("<svgx></svgx>", MAX)).toEqual({ type: "rejected", reason: "unsupported" })
		expect(prepareSvgThumb("not markup at all", MAX)).toEqual({ type: "rejected", reason: "unsupported" })
	})

	it("refuses an entity that references another (billion laughs)", () => {
		const bomb = '<!DOCTYPE svg [<!ENTITY a "lol"><!ENTITY b "&a;&a;">]><svg>&b;</svg>'

		expect(prepareSvgThumb(bomb, MAX)).toEqual({ type: "rejected", reason: "unsupported" })
	})

	it("refuses a reference hidden behind a quoted '>' in an entity value", () => {
		const bomb = '<!DOCTYPE svg [<!ENTITY a "lol"><!ENTITY b "x>&a;&a;">]><svg>&b;</svg>'

		expect(prepareSvgThumb(bomb, MAX)).toEqual({ type: "rejected", reason: "unsupported" })
	})

	it("refuses an entity chain hidden behind a quoted ']>' that fakes the subset's end", () => {
		const bomb = '<!DOCTYPE svg [ <!ENTITY a "]><!--"> <!ENTITY l0 "ha"> <!ENTITY l1 "&l0;&l0;"> ]><!-- x --><svg>&l1;</svg>'

		expect(prepareSvgThumb(bomb, MAX)).toEqual({ type: "rejected", reason: "unsupported" })
	})

	it("refuses a fake root quoted inside the subset", () => {
		const bomb = '<!DOCTYPE svg [ <!ENTITY a "]><svg>"> <!ENTITY l0 "ha"> <!ENTITY l1 "&l0;&l0;"> ]><svg>&l1;</svg>'

		expect(prepareSvgThumb(bomb, MAX)).toEqual({ type: "rejected", reason: "unsupported" })
	})

	it("reads past quotes, comments and processing instructions to the subset's real end", () => {
		const safe =
			'<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "a>b.dtd" [ <!-- don\'t ]> --> <?pi ]> ?> <!ENTITY ns "x]>y"> ]><svg viewBox="0 0 2 1"/>'

		expect(prepareSvgThumb(safe, MAX)).toMatchObject({ type: "ok", width: 384, height: 192 })
	})

	it("refuses parameter and external entities", () => {
		expect(prepareSvgThumb('<!DOCTYPE svg [<!ENTITY % p "x">]><svg/>', MAX)).toEqual({ type: "rejected", reason: "unsupported" })
		expect(prepareSvgThumb('<!DOCTYPE svg [<!ENTITY e SYSTEM "file:///etc/passwd">]><svg>&e;</svg>', MAX)).toEqual({
			type: "rejected",
			reason: "unsupported"
		})
	})

	it("accepts a plain string entity, as Illustrator exports declare", () => {
		const illustrator =
			'<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd" [<!ENTITY ns_svg "http://www.w3.org/2000/svg">]><svg viewBox="0 0 2 1"/>'

		expect(prepareSvgThumb(illustrator, MAX)).toMatchObject({ type: "ok", width: 384, height: 192 })
	})

	it("refuses one large entity referenced many times (quadratic blowup)", () => {
		const bomb = `<!DOCTYPE svg [<!ENTITY a "${"<g/>".repeat(16 * 1024)}">]><svg>${"&a;".repeat(1000)}</svg>`

		expect(prepareSvgThumb(bomb, MAX)).toEqual({ type: "rejected", reason: "unsupported" })
	})

	it("bounds the expansion at 4 MiB, counting references in the root tag too", () => {
		const entity = `<!ENTITY a "${"x".repeat(1024 * 1024 + 1)}">`
		const svg = (inBody: number): string => `<!DOCTYPE svg [${entity}]><svg data-a="&a;">${"&a;".repeat(inBody)}</svg>`

		expect(prepareSvgThumb(svg(2), MAX).type).toBe("ok")
		expect(prepareSvgThumb(svg(3), MAX)).toEqual({ type: "rejected", reason: "unsupported" })
	})

	it("accepts namespace entities used throughout, with thousands of references that expand nothing", () => {
		const names = Array.from({ length: 24 }, (_, index) => `ns_${String(index)}`)
		const declared = names.map(name => `<!ENTITY ${name} "http://ns.adobe.com/${name}/${"1.0/".repeat(12)}">`).join("\n")
		const used = names.map(name => `xmlns:${name}="&${name};"`).join(" ")
		const inert = "&#xA;&#10;&amp;&lt;&gt;&quot;&apos;".repeat(5000)
		const illustrator = `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd" [${declared}]><svg ${used} viewBox="0 0 2 1"><metadata>${inert}</metadata></svg>`

		expect(prepareSvgThumb(illustrator, MAX)).toMatchObject({ type: "ok", width: 384, height: 192 })
	})

	it("accepts one short entity per style, referenced on every drawn element", () => {
		const declared = Array.from(
			{ length: 60 },
			(_, index) => `<!ENTITY st${String(index)} "fill:#0${String(index)};stroke:#${"0".repeat(60)};">`
		)
		const drawn = Array.from({ length: 3000 }, (_, index) => `<path style="&st${String(index % 60)};" d="M0 0h1"/>`)
		const illustrator = `<!DOCTYPE svg [${declared.join("\n")}]><svg viewBox="0 0 2 1">${drawn.join("")}</svg>`

		expect(prepareSvgThumb(illustrator, MAX)).toMatchObject({ type: "ok", width: 384, height: 192 })
	})

	it("calls a truncated prolog or root tag corrupt", () => {
		expect(prepareSvgThumb("<!-- never closed <svg/>", MAX)).toEqual({ type: "rejected", reason: "corrupt" })
		expect(prepareSvgThumb('<svg viewBox="0 0 1 1', MAX)).toEqual({ type: "rejected", reason: "corrupt" })
		expect(prepareSvgThumb('<!DOCTYPE svg [<!ENTITY a "b">', MAX)).toEqual({ type: "rejected", reason: "corrupt" })
	})
})
