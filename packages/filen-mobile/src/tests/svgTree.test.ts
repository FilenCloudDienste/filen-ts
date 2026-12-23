import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import { createRequire, wrap } from "node:module"
import { runInThisContext } from "node:vm"
import type { XmlAST, parse as parseSvg } from "react-native-svg"
import { derivedViewBox, prepareSvgTree } from "@/components/drivePreview/svgTree"

// The library's own parser, with the native elements it maps tags to left out.
const { parse } = ((): { parse: typeof parseSvg } => {
	const file = createRequire(import.meta.url).resolve("react-native-svg/lib/commonjs/xml.js")
	const module = { exports: {} as { parse: typeof parseSvg } }
	const react = { Component: class {}, createElement: () => null }

	runInThisContext(wrap(readFileSync(file, "utf8")))(
		module.exports,
		(name: string) => (name === "react" ? react : { tags: {} }),
		module
	)

	return module.exports
})()

function prepared(xml: string): XmlAST {
	let root: XmlAST | null = null

	parse(xml, tree => {
		root = prepareSvgTree(tree)

		return { ...root, children: [] }
	})

	if (root === null) {
		throw new Error("no root")
	}

	return root
}

function find(root: XmlAST, tag: string): XmlAST[] {
	return root.children.flatMap(child => (typeof child === "string" ? [] : [...(child.tag === tag ? [child] : []), ...find(child, tag)]))
}

describe("prepareSvgTree — external images", () => {
	it.each([
		'href="https://host.example/p.png"',
		'href="http://host.example/p.png"',
		'href="//host.example/p.png"',
		'href="file:///data/p.png"',
		'href="content://media/1"',
		'xlink:href="https://host.example/p.png"',
		'xlink-href="https://host.example/p.png"',
		'href="7"',
		"href"
	])("drops %s", attribute => {
		const root = prepared(`<svg><image width="1" ${attribute}/><g><defs><feImage ${attribute}/></defs></g></svg>`)
		const [image] = find(root, "image")

		expect(image?.props).toEqual({ width: 1 })
		expect(find(root, "feImage")[0]?.props).toEqual({})
	})

	// The native loaders read the picture from its bytes, whatever type the file declares.
	it.each(["data:;base64,AA==", "data:img/png;base64,AA==", "data:application/octet-stream;base64,AA=="])(
		"keeps the embedded picture %s",
		href => {
			expect(find(prepared(`<svg><image href="${href}"/></svg>`), "image")[0]?.props).toEqual({ href })
		}
	)

	it("keeps an embedded picture, also beside a dropped reference", () => {
		const root = prepared(
			'<svg><image href=" DATA:image/png;base64,AA=="/><image href="https://host.example/p.png" xlink:href="data:image/png;base64,BB=="/></svg>'
		)

		expect(find(root, "image").map(image => image.props)).toEqual([
			{ href: " DATA:image/png;base64,AA==" },
			{ xlinkHref: "data:image/png;base64,BB==" }
		])
	})

	it("keeps local references on other elements", () => {
		const root = prepared('<svg><path id="p"/><use href="#p"/><use xlink:href="#p"/></svg>')

		expect(find(root, "use").map(use => use.props)).toEqual([{ href: "#p" }, { xlinkHref: "#p" }])
	})
})

describe("prepareSvgTree — reference cycles", () => {
	it.each([
		["a use of its own ancestor", '<g id="a"><use href="#a"/></g>'],
		["xlink:href", '<g id="a"><use xlink:href="#a"/></g>'],
		["href winning over xlink:href", '<g id="b"/><g id="a"><use xlink:href="#b" href="#a"/></g>'],
		["a document prefix in the reference", '<g id="a"><use href="other.svg#a"/></g>'],
		["two steps", '<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>'],
		["a symbol", '<symbol id="a"><use href="#a"/></symbol>'],
		["an id set through style", '<g style="id:a"><use href="#a"/></g>'],
		["a text path on its own text", '<text id="a"><textPath href="#a">x</textPath></text>'],
		["mask", '<mask id="a"><rect mask="url(#a)"/></mask>'],
		["clip-path", '<clipPath id="a"><rect clip-path="url(#a)"/></clipPath>'],
		["filter", '<filter id="a"><g filter="url(#a)"/></filter>'],
		["marker", '<marker id="a"><path marker="url(#a)"/></marker>'],
		["marker-start", '<marker id="a"><path marker-start="url(#a)"/></marker>'],
		["marker-mid", '<marker id="a"><path marker-mid="url(#a)"/></marker>'],
		["marker-end", '<marker id="a"><path marker-end="url(#a)"/></marker>'],
		["fill", '<pattern id="a"><rect fill="url(#a)"/></pattern>'],
		["stroke", '<pattern id="a"><rect stroke="url(#a)"/></pattern>'],
		["a style declaration", '<pattern id="a"><rect style="stroke: red; fill: url(#a)"/></pattern>'],
		[
			"a pattern reached through the paint of the element a marker is on",
			'<pattern id="p"><rect fill="context-fill"/></pattern><marker id="m"><path fill="context-fill"/></marker><path fill="url(#p)" marker-end="url(#m)"/>'
		],
		["a context paint on an element with a marker of its own", '<path fill="context-fill" marker-end="url(#m)"/>'],
		["a context paint inherited by one", '<g id="a"><path marker-end="url(#m)"/></g><use href="#a" stroke="context-stroke"/>'],
		["an id repeated later", '<g id="a"><use href="#a"/></g><svg><g id="a"/></svg>'],
		["an id repeated earlier", '<g id="a"/><g id="a"><use href="#a"/></g>']
	])("refuses %s", (_name, body) => {
		expect(() => prepared(`<svg>${body}</svg>`)).toThrow()
	})

	it.each([
		["repeated uses", '<defs><g id="a"><path id="b"/></g></defs><use href="#a"/><use href="#a"/><use href="#b"/>'],
		["a mask sharing its id with the group it masks", '<g id="a" mask="url(#a)"><mask id="a"><rect/></mask></g>'],
		["a link to the element around it", '<g id="a"><a href="#a"><path/></a></g>'],
		["the root's id", '<use href="#root"/>'],
		["a missing target", '<use href="#none"/><rect fill="url(#none)"/>'],
		["a value that is not a string", '<g id="1"><use href="1"/><rect mask="1" fill/></g>'],
		[
			"a marker in the colour of its line, beside a pattern",
			'<pattern id="p"><path stroke="red"/></pattern><marker id="m"><g fill="context-stroke"><path/></g></marker><path fill="url(#p)" marker-end="url(#m)"/>'
		],
		["an attribute winning over its style", '<pattern id="a"><rect fill="red" style="fill:url(#a)"/></pattern>'],
		["text between elements", '<g id="a">#a<text>url(#a)</text></g>']
	])("accepts %s", (_name, body) => {
		expect(() => prepared(`<svg id="root">${body}</svg>`)).not.toThrow()
	})
})

describe("prepareSvgTree — inherited paint", () => {
	const DEFAULTS = { fill: "black", stroke: "none" }

	it("keeps a pattern set around a pattern, mask or marker out of it", () => {
		const root = prepared(
			'<svg><g fill="url(#p)"><pattern id="p"><rect/></pattern><mask id="m"><circle/></mask><marker id="k"><path/></marker><g><mask><ellipse/></mask></g><line/></g></svg>'
		)

		for (const tag of ["rect", "circle", "path", "ellipse"]) {
			expect(find(root, tag)[0]?.props).toEqual(DEFAULTS)
		}

		expect(find(root, "line")[0]?.props).toEqual({})
	})

	it("keeps a pattern set on a use out of the element both draw", () => {
		const root = prepared(
			'<svg><defs><g id="s"><rect/></g><pattern id="p"><use href="#s"/></pattern></defs><use href="#s" style="stroke:url(#p)"/></svg>'
		)

		expect(find(root, "use").map(use => use.props)).toEqual([
			{ href: "#s", ...DEFAULTS },
			{ href: "#s", style: { stroke: "url(#p)" } }
		])
	})

	it("keeps the paint such content sets, or takes from its mask", () => {
		const root = prepared(
			'<svg><pattern id="p" fill="blue"><rect style="stroke:green"/></pattern><mask fill="white"><circle/></mask><mask><path fill="url(#p)"/></mask><g fill="url(#p)"><line/></g></svg>'
		)

		expect(find(root, "rect")[0]?.props).toEqual({ fill: "black", style: { stroke: "green" } })
		expect(find(root, "circle")[0]?.props).toEqual({ fill: "white", stroke: "none" })
		expect(find(root, "path")[0]?.props).toEqual({ fill: "url(#p)", stroke: "none" })
	})

	it("keeps the paint a mask takes from the elements around it", () => {
		const maskContent = (body: string) =>
			find(
				prepared(
					`<svg fill="none"><defs><pattern id="p"><path stroke="red"/></pattern><linearGradient id="l"/><path id="s"/></defs><use href="#s" fill="url(#p)"/>${body}</svg>`
				),
				"rect"
			)[0]?.props

		const mask = "<mask><rect/></mask>"

		expect(maskContent(`<g fill="white">${mask}</g>`)).toEqual({ fill: "white", stroke: "none" })
		expect(maskContent(`<g style="fill:white" stroke="red"><g>${mask}</g></g>`)).toEqual({ fill: "white", stroke: "red" })
		expect(maskContent(`<g fill="url(#l)">${mask}</g>`)).toEqual({ fill: "url(#l)", stroke: "none" })
		expect(maskContent(mask)).toEqual({ fill: "none", stroke: "none" })

		// What would draw it again without end, and what the library does not hand on.
		expect(maskContent(`<g fill="white"><g fill="url(#p)">${mask}</g></g>`)).toEqual(DEFAULTS)
		expect(maskContent(`<g fill="white"><g fill="context-fill">${mask}</g></g>`)).toEqual(DEFAULTS)
		expect(maskContent(`<g fill="white"><defs>${mask}</defs></g>`)).toEqual(DEFAULTS)
		expect(maskContent(`<g fill="white"><symbol fill="white">${mask}</symbol></g>`)).toEqual(DEFAULTS)
	})

	it("leaves the pattern of a mask to be inherited, as the pattern may reuse what the mask holds", () => {
		const root = prepared(
			'<svg><pattern id="p"><use href="#g"/></pattern><mask fill="url(#p)"><g id="g"><line/></g><mask><circle/></mask></mask></svg>'
		)

		expect(find(root, "use")[0]?.props).toEqual({ href: "#g", ...DEFAULTS })
		expect(find(root, "g")[0]?.props).toEqual({ id: "g", stroke: "none" })
		expect(find(root, "circle")[0]?.props).toEqual(DEFAULTS)
	})

	it("keeps the pattern a context paint resolves to out of its own content", () => {
		const group = prepared(
			'<svg><marker id="m"><g fill="context-fill"><pattern id="p"><rect/></pattern></g></marker><path fill="url(#p)" marker-end="url(#m)"/></svg>'
		)
		const use = prepared(
			'<svg><marker id="m"><use href="#s" fill="context-fill"/></marker><pattern id="p"><use href="#s"/></pattern><g id="s"><rect/></g><path fill="url(#p)" marker-end="url(#m)"/></svg>'
		)

		expect(find(group, "rect")[0]?.props).toEqual(DEFAULTS)
		expect(find(use, "use")[1]?.props).toEqual({ href: "#s", ...DEFAULTS })
	})

	it("changes nothing where no pattern can be inherited", () => {
		const root = prepared(
			'<svg><pattern id="p"><rect/></pattern><linearGradient id="l"/><g fill="url(#l)"><mask><circle/></mask></g><path fill="url(#p)"/></svg>'
		)

		expect([...find(root, "rect"), ...find(root, "circle")].map(element => element.props)).toEqual([{}, {}])
	})
})

describe("prepareSvgTree — expansion", () => {
	function doubling(levels: number): string {
		return Array.from({ length: levels }, (_, level) => `<g id="l${level + 1}">${`<use href="#l${level}"/>`.repeat(2)}</g>`).join("")
	}

	it("accepts a symbol reused thousands of times", () => {
		expect(() =>
			prepared(`<svg><symbol id="s">${"<path/>".repeat(50)}</symbol>${'<use href="#s"/>'.repeat(5_000)}</svg>`)
		).not.toThrow()
	})

	it("refuses nested reuse that doubles at every level", () => {
		expect(() => prepared(`<svg><g id="l0"><path/></g>${doubling(8)}</svg>`)).not.toThrow()
		expect(() => prepared(`<svg><g id="l0"><path/></g>${doubling(30)}</svg>`)).toThrow()
	})

	it("refuses nested masks, each drawn twice", () => {
		const masks = (levels: number) =>
			Array.from({ length: levels }, (_, level) => `<mask id="m${level + 1}"><rect mask="url(#m${level})"/></mask>`).join("")

		expect(() => prepared(`<svg>${masks(4)}<rect mask="url(#m4)"/></svg>`)).not.toThrow()
		expect(() => prepared(`<svg>${masks(30)}<rect mask="url(#m30)"/></svg>`)).toThrow()
	})

	it("refuses nested markers, each drawn at every vertex", () => {
		const markers = (levels: number, attribute: string, path: string) =>
			Array.from(
				{ length: levels },
				(_, level) => `<marker id="m${level + 1}"><path ${path} ${attribute}="url(#m${level})"/></marker>`
			).join("")

		const line = `d="M0 0${"l1 1".repeat(1_000)}"`

		expect(() => prepared(`<svg>${markers(4, "marker-mid", line)}</svg>`)).toThrow()
		expect(() => prepared(`<svg>${markers(4, "marker", `d="M0 0h${".5".repeat(1_000)}"`)}</svg>`)).toThrow()
		expect(() => prepared(`<svg>${markers(4, "marker-end", line)}</svg>`)).not.toThrow()
	})

	it("counts the points of a text outline, which carries markers too", () => {
		const markers = (characters: number) =>
			Array.from(
				{ length: 4 },
				(_, level) =>
					`<marker id="m${level + 1}"><text><tspan marker-mid="url(#m${level})">${"a".repeat(characters)}</tspan></text></marker>`
			).join("")

		expect(() => prepared(`<svg>${markers(1_000)}<path d="M0 0h1v1" marker-mid="url(#m4)"/></svg>`)).toThrow()
		expect(() =>
			prepared(`<svg><marker id="m"><circle/><path/></marker><g marker="url(#m)"><text>${"a".repeat(1_000)}</text></g></svg>`)
		).not.toThrow()
	})

	it("counts the vertices of everything a marked group draws", () => {
		const group = (count: number) =>
			`<svg><marker id="m">${"<path/>".repeat(100)}</marker><g id="a">${"<polyline points='0,0 1,1 2,2'/>".repeat(count)}</g><g marker-mid="url(#m)"><use href="#a"/></g></svg>`

		expect(() => prepared(group(100))).not.toThrow()
		expect(() => prepared(group(1_000))).toThrow()
	})

	it("accepts a long line with a small marker", () => {
		const points = Array.from({ length: 20_000 }, (_, index) => `${index}.25,-${index}`).join(" ")

		expect(() =>
			prepared(`<svg><marker id="m"><circle/><path/></marker><polyline points="${points}" marker-mid="url(#m)"/></svg>`)
		).not.toThrow()
	})

	it("counts a pattern once for each element that inherits it", () => {
		const patterns = Array.from(
			{ length: 4 },
			(_, level) => `<pattern id="p${level + 1}"><g fill="url(#p${level})">${"<rect/>".repeat(100)}</g></pattern>`
		).join("")

		expect(() => prepared(`<svg><pattern id="p0"><rect/></pattern>${patterns}</svg>`)).toThrow()
		expect(() =>
			prepared(`<svg><pattern id="p"><path/><path/></pattern><g fill="url(#p)">${"<rect/>".repeat(10_000)}</g></svg>`)
		).not.toThrow()
	})

	it("counts a repeated id once per reference", () => {
		const sheet = `<svg><g id="a">${"<path/>".repeat(10)}</g>${'<use href="#a"/>'.repeat(20)}</svg>`

		expect(() => prepared(`<svg>${sheet.repeat(200)}</svg>`)).not.toThrow()
	})

	it("refuses nesting too deep to draw, by elements or by references", () => {
		const chain = Array.from({ length: 200 }, (_, index) => `<g id="c${index + 1}"><use href="#c${index}"/></g>`).join("")

		expect(() => prepared(`<svg>${"<g>".repeat(100)}<path/>${"</g>".repeat(100)}</svg>`)).not.toThrow()
		expect(() => prepared(`<svg>${"<g>".repeat(50_000)}<path/>${"</g>".repeat(50_000)}</svg>`)).toThrow()
		expect(() => prepared(`<svg><g id="c0"/>${chain}</svg>`)).toThrow()
	})
})

describe("derivedViewBox", () => {
	it.each([
		[{ width: 24, height: 48 }, "0 0 24 48"],
		[{ width: "24px", height: "12.5" }, "0 0 24 12.5"],
		[{ width: 24, height: 24, viewBox: "0 0 0 0" }, "0 0 24 24"],
		[{ width: 24, height: 24, viewBox: true }, "0 0 24 24"],
		[{ width: 24, height: 24, viewBox: "0 0 48 48" }, undefined],
		[{ viewBox: "0 0 48 48" }, undefined],
		[{ width: "100%", height: "100%" }, undefined],
		[{ width: 24 }, undefined],
		[{ width: 0, height: 24 }, undefined],
		[{ width: true, height: true }, undefined],
		[{}, undefined],
		[undefined, undefined]
	])("reads %o as %s", (props, viewBox) => {
		expect(derivedViewBox(props)).toBe(viewBox)
	})
})
