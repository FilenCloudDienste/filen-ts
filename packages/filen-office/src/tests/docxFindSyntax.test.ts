import type { Node } from "prosemirror-model"
import { TextSelection, type Transaction } from "prosemirror-state"
import { describe, expect, it, vi } from "vitest"
import {
	DocxEditorSession,
	FindChar,
	docxSchema,
	findInStory,
	findPattern,
	findQuery,
	findSpecialCode,
	findSpansParagraphs,
	findText,
	matchHolds,
	replaceAll,
	replaceMatches,
	replacementPieces
} from "@filen/office/core/docx/edit"
import { paragraphChange } from "../core/docx/review/track"
import { nodeText, openSpec, sessionOf } from "./docxEditFixtures"
import { p } from "./docxSynthetic"

const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
const TAB = "<w:r><w:tab/></w:r>"
const BREAK = "<w:r><w:br/></w:r>"

function replacing(result: ReturnType<typeof replaceAll>): { readonly tr: Transaction; readonly count: number } {
	if (result === null || !("tr" in result)) throw new Error(`nothing replaced: ${JSON.stringify(result)}`)

	return result
}

function paragraphs(doc: Node): string[] {
	const out: string[] = []

	doc.forEach(child => {
		out.push(nodeText(child))
	})

	return out
}

function covered(doc: Node, query: string, options: Parameters<typeof findInStory>[2] = {}): string[] {
	return findInStory(doc, query, options).map(match =>
		doc.textBetween(match.from, match.to, "|", leaf => (leaf.type.name === "tab" ? "\t" : "\n"))
	)
}

describe("findPattern syntaxes", () => {
	it("reads Word's special characters in a literal query and leaves an unknown caret as typed", () => {
		expect(findPattern("^t")?.test("a\tb")).toBe(true)
		expect(findPattern("^#^#")?.exec("ab 42")?.[0]).toBe("42")
		expect(findPattern("^$")?.exec("1 x")?.[0]).toBe("x")
		expect(findPattern("2^^3")?.test("2^3")).toBe(true)
		expect(findPattern("a^")?.test("a^")).toBe(true)
		expect(findPattern("^q")?.test("^q")).toBe(true)
		expect(findPattern("^9")?.test("\t")).toBe(true)
		expect(findPattern("^u8212")?.test("—")).toBe(true)
		expect(findPattern("a.b")?.test("axb")).toBe(false)
		expect(findSpansParagraphs(findPattern("^p") as RegExp)).toBe(true)
		expect(findSpansParagraphs(findPattern("^13") as RegExp)).toBe(true)
		expect(findSpansParagraphs(findPattern("p") as RegExp)).toBe(false)
	})

	it("goes across paragraphs only for a query that can match a paragraph mark", () => {
		const spans = (query: string, syntax: "literal" | "wildcards" | "regex" = "literal"): boolean =>
			findSpansParagraphs(findPattern(query, { syntax }) as RegExp)

		expect(spans("^?")).toBe(false)
		expect(spans("a?b", "wildcards")).toBe(false)
		expect(spans("a*b", "wildcards")).toBe(false)
		expect(spans("[!a]", "wildcards")).toBe(false)
		expect(spans("a^pb", "wildcards")).toBe(true)
		expect(spans("a.b", "regex")).toBe(false)
		expect(spans("a[^x]b", "regex")).toBe(false)
		expect(spans("a\\u2029b", "regex")).toBe(true)
	})

	it("reads ^nnn and ^0nnn as Windows-1252 codes of at most three digits", () => {
		expect(findPattern("^0151")?.test("\u2014")).toBe(true)
		expect(findPattern("^151")?.test("\u2014")).toBe(true)
		expect(findPattern("^1234")?.exec("x{4")?.[0]).toBe("{4")
		expect(findPattern("^065")?.test("A")).toBe(true)
		expect(findPattern("^999")?.test("^999")).toBe(true)
	})

	it("leaves a caret before a code of no character text can hold as typed", () => {
		for (const syntax of ["literal", "wildcards"] as const) {
			for (const query of ["x^2", "10^6", "^0", "^8", "^15", "^29", "^u2", "^u55296", "^u57328", "^u65535"]) {
				expect(findPattern(query, { syntax })?.exec(`a ${query} b`)?.[0], query).toBe(query)
				expect(replacementPieces(query, syntax), query).toEqual([query])
			}

			expect(findPattern("^u57328", { syntax })?.test(FindChar.footnote)).toBe(false)

			const held: readonly [query: string, char: string][] = [
				["^9", FindChar.tab],
				["^10", "\n"],
				["^11", FindChar.lineBreak],
				["^12", FindChar.pageBreak],
				["^13", FindChar.paragraph],
				["^14", FindChar.columnBreak],
				["^30", FindChar.noBreakHyphen],
				["^31", FindChar.softHyphen],
				["^32", " "],
				["^065", "A"],
				["^0151", "\u2014"],
				["^u128512", "\u{1F600}"]
			]

			for (const [query, char] of held) {
				expect(findPattern(query, { syntax })?.exec(`(${char})`)?.[0], query).toBe(char)
				expect(replacementPieces(query, syntax), query).toEqual([char])
			}
		}
	})

	it("checks whole words against what an edge's special character stands for", () => {
		expect(findPattern("foo^t", { wholeWord: true })?.test("foo\tbar")).toBe(true)
		expect(findPattern("end^p", { wholeWord: true })?.test(`end${FindChar.paragraph}Next`)).toBe(true)
		expect(findPattern("^tfoo", { wholeWord: true })?.test("\tfoobar")).toBe(false)
		expect(findPattern("foo^065", { wholeWord: true })?.test("fooAB")).toBe(false)
	})

	it("keeps a regular expression's wide atoms off inline objects", () => {
		const regex = (query: string): RegExp | null => findPattern(query, { syntax: "regex" })

		for (const query of ["a.b", "a[^x]b", "a[\\s\\S]b", "a\\Sb", "a\\Wb", "a\\Db", "a\\P{L}b", "a[^]b"]) {
			expect(regex(query)?.test(`a${FindChar.other}b`), query).toBe(false)
			expect(regex(query)?.test(`a${FindChar.graphic}b`), query).toBe(false)
			expect(regex(query)?.test(`a${FindChar.footnote}b`), query).toBe(false)
		}

		expect(regex("a.b")?.test("a-b")).toBe(true)
		expect(regex("a[^x]{2}b")?.test("a-+b")).toBe(true)
		expect(regex("\\.")?.exec("ab.")?.[0]).toBe(".")
		expect(regex("(?<=.)b")?.exec("ab")?.[0]).toBe("b")
	})

	it("reads Word's wildcards", () => {
		const first = (query: string, text: string): string | undefined => findPattern(query, { syntax: "wildcards" })?.exec(text)?.[0]

		expect(first("c?t", "the cot")).toBe("cot")
		expect(first("b*d", "abcd bd")).toBe("bcd")
		expect(first("<int", "print int")).toBe("int")
		expect(first("in>", "inside in")).toBe("in")
		expect(first("[0-9]@", "x 2026 y")).toBe("2026")
		expect(first("[!a-z ]", "ab 7")).toBe("7")
		expect(first("10{2,}", "1 10 100 1000")).toBe("100")
		expect(first("lo{1;2}k", "lk lok look")).toBe("lok")
		expect(first("\\?", "why?")).toBe("?")
		expect(first("(a)\\1", "a aa")).toBe("aa")
		// What is not a wildcard query matches nothing.
		expect(findPattern("@a", { syntax: "wildcards" })).toBeNull()
		expect(findPattern("[a", { syntax: "wildcards" })).toBeNull()
		expect(findPattern("(a", { syntax: "wildcards" })).toBeNull()
		expect(findPattern("a{x}", { syntax: "wildcards" })).toBeNull()
	})

	it("reads special characters in a wildcard set", () => {
		const pattern = (query: string): RegExp => {
			const made = findPattern(query, { syntax: "wildcards" })

			if (made === null) throw new Error(`invalid: ${query}`)

			return made
		}
		const all = (query: string, text: string): string[] => [...text.matchAll(pattern(query))].map(match => match[0])
		const mark = FindChar.paragraph

		expect(all("[^t ]{2,}", "a better\t \tone")).toEqual(["\t \t"])
		expect(all("[!^13]@", `a13b${mark}c`)).toEqual(["a13b", "c"])
		expect(all("[!^t]@", "at\tb")).toEqual(["at", "b"])
		expect(all("[^13]", `13^${mark}`)).toEqual([mark])
		expect(all("[^p^l]", `pl${mark}\n`)).toEqual([mark, "\n"])
		expect(findSpansParagraphs(pattern("[^13]"))).toBe(true)
		expect(findSpansParagraphs(pattern("[^p]"))).toBe(true)
		expect(findSpansParagraphs(pattern("[!^13]"))).toBe(false)
		expect(findSpansParagraphs(pattern("[^t ]"))).toBe(false)

		// Members a set of the pattern would read as its own syntax.
		expect(all("[^92^93^45]", "a\\]-^92z")).toEqual(["\\", "]", "-"])
		expect(all("[a^45z]", "a-mz")).toEqual(["a", "-", "z"])
		expect(all("[^91^94]", "a[^b")).toEqual(["[", "^"])

		// A caret that starts none is itself, as are the codes only a find outside a set has.
		expect(all("[a^]", "b^a")).toEqual(["^", "a"])
		expect(all("[^^]", "b^")).toEqual(["^"])
		expect(all("[^0-9]", "a ^07")).toEqual(["^", "0", "7"])
		expect(all("[^a-c]", "xb^")).toEqual(["b", "^"])
		expect(all("[^#^w]", "1 #w^")).toEqual(["#", "w", "^"])
	})

	it("reads a wildcard set's ranges between character codes by code", () => {
		const all = (query: string, text: string): string[] | null => {
			const pattern = findPattern(query, { syntax: "wildcards" })

			return pattern === null ? null : [...text.matchAll(pattern)].map(match => match[0])
		}
		const mark = FindChar.paragraph

		expect(all("[^65-^90]", "aBZ-5")).toEqual(["B", "Z"])
		expect(all("[^65-Z]", "aBZ-5")).toEqual(["B", "Z"])
		expect(all("[a-^122_]", "Az_-")).toEqual(["z", "_"])
		expect(all("[^43-^45]", "+,-.")).toEqual(["+", ",", "-"])
		expect(all("[^u8211-^u8212]", "-\u2013\u2014")).toEqual(["\u2013", "\u2014"])
		expect(all("[^9-^13]", `az 9\t\n\f${mark}`)).toEqual(["\t", "\n", "\f", mark])
		expect(all("[!^9-^13]@", `az 9\tb${mark}`)).toEqual(["az 9", "b"])
		expect(all("[^0128-^0151]", "a\u20AC\u2014\u0100")).toEqual(["\u20AC", "\u2014"])
		expect(findSpansParagraphs(findPattern("[^9-^13]", { syntax: "wildcards" }) as RegExp)).toBe(true)

		// An end whose code is not its character's place in the pattern has no range with anything else.
		const invalid = ["[^t-^p]", "[a-^13]", "[^t-z]", "[^1-^t]", "[a-^0151]", "[^90-^65]", "[^u90-^u65]", "[^1-^300]"]

		for (const query of invalid) expect(all(query, "a"), query).toBeNull()
	})

	it("reads a wildcard set's ranges that end in a code of no character", () => {
		const all = (query: string, text: string): string | null => {
			const pattern = findPattern(query, { syntax: "wildcards" })

			return pattern === null ? null : [...text.matchAll(pattern)].map(match => match[0]).join("")
		}
		const mark = FindChar.paragraph
		const ascii = "A 019 (x), z.\tTt^~-\n\f"
		const text = `${ascii}\u00E9\u4E00${FindChar.graphic}${mark}\u{1F600}`

		for (const query of ["[!^1-^127]", "[!^0-^127]", "[!^001-^0127]", "[!^u1-^u127]", "[!^u0-^127]", "[!^1-^u127]"]) {
			expect(all(query, text), query).toBe("\u00E9\u4E00\u{1F600}")
		}

		for (const query of ["[^1-^127]", "[^0-^127]", "[^u1-^u127]"]) expect(all(query, text), query).toBe(`${ascii}${mark}`)
		for (const query of ["[!^1-^255]", "[!^000-^255]"]) expect(all(query, `${text}\u20AC`), query).toBe("\u4E00\u{1F600}")

		expect(all("[^u128-^u65535]", text)).toBe("\u00E9\u4E00")
		expect(all("[^u128-^u131071]", text)).toBe("\u00E9\u4E00\u{1F600}")
		expect(all("[\u0080-^u65535]", text)).toBe("\u00E9\u4E00")
		expect(findSpansParagraphs(findPattern("[^u128-^u65535]", { syntax: "wildcards" }) as RegExp)).toBe(false)
		expect(findSpansParagraphs(findPattern("[^u1-^u127]", { syntax: "wildcards" }) as RegExp)).toBe(true)
		expect(all("[^1-^31]", `a 1^\t${mark}\n${FindChar.softHyphen}`)).toBe(`\t${mark}\n${FindChar.softHyphen}`)
		expect(all("[^u9-^u13]", `a 9\t${mark}`)).toBe(`\t${mark}`)
		expect(all("[^1-^8^65]", "1^8A")).toBe("A")

		// A set of nothing text can hold is none.
		for (const query of ["[^2-^8]", "[!^2-^8]", "[^u15-^u29]"]) expect(all(query, "a"), query).toBeNull()

		// Against a plain character the caret is one.
		expect(all("[^1-9]", "^0 19-")).toBe("^19")
		expect(all("[+-^0-9]", "+5^a")).toBe("+5^")
	})

	it("keeps a wildcard set's ranges off inline objects", () => {
		for (const query of ["a[ -\uFF5E]b", "a[^u32-^u65374]b"]) {
			const pattern = (): RegExp | null => findPattern(query, { syntax: "wildcards" })

			expect(pattern()?.test("a\u4E00b"), query).toBe(true)
			expect(pattern()?.test(`a${FindChar.other}b`), query).toBe(false)
			expect(pattern()?.test(`a${FindChar.footnote}b`), query).toBe(false)
		}
	})

	it("reads a regular expression and refuses an invalid one", () => {
		expect(findPattern("\\d+", { syntax: "regex" })?.exec("ab 42")?.[0]).toBe("42")
		expect(findPattern("^ab$", { syntax: "regex" })?.test("ab")).toBe(true)
		// Wildcards always match case, as Word's do.
		expect(findPattern("Ab", { syntax: "wildcards" })?.test("ab")).toBe(false)
		expect(findPattern("(", { syntax: "regex" })).toBeNull()
		// Whole words apply to literal text only.
		expect(findPattern("a", { syntax: "regex", wholeWord: true })?.test("cat")).toBe(true)
	})
})

describe("replacementPieces", () => {
	it("reads Word's special characters and groups, and LibreOffice's references", () => {
		expect(replacementPieces("a^pb^t^&^^")).toEqual([`a${FindChar.paragraph}b${FindChar.tab}`, 0, "^"])
		expect(replacementPieces("\\2 \\1\\\\", "wildcards")).toEqual([2, " ", 1, "\\"])
		expect(replacementPieces("\\2", "literal")).toEqual(["\\2"])
		expect(replacementPieces("$2-$1 & \\& \\n\\t$x", "regex")).toEqual([2, "-", 1, " ", 0, ` & ${FindChar.paragraph}${FindChar.tab}$x`])
	})

	it("offers each special character in the syntax of the field", () => {
		expect(findSpecialCode("paragraph", "find")).toBe("^p")
		expect(findSpecialCode("anyCharacter", "find", "wildcards")).toBe("?")
		expect(findSpecialCode("anyCharacter", "replace")).toBeUndefined()
		expect(findSpecialCode("foundText", "replace", "regex")).toBe("$0")
		expect(findSpecialCode("paragraph", "find", "regex")).toBeUndefined()
		expect(findSpecialCode("paragraph", "replace", "regex")).toBe("\\n")
	})
})

describe("find with special characters", () => {
	it("finds tabs and line breaks, which atoms stand for one position each", async () => {
		const session = await sessionOf({ body: `<w:p>${run("a")}${TAB}${run("b")}${BREAK}${run("c")}</w:p>` })
		const doc = session.state.doc

		expect(covered(doc, "^t")).toEqual(["\t"])
		expect(covered(doc, "a^tb^lc")).toEqual(["a\tb\nc"])
		expect(covered(doc, "\\tb\\n", { syntax: "regex" })).toEqual(["\tb\n"])
		expect(findInStory(doc, "ab")).toEqual([])
	})

	it("goes on past an empty match next to a character outside the BMP", async () => {
		const { doc } = (await sessionOf({ body: p("a\u{1F600}b") + p("\u{1F600}") })).state
		const exec = RegExp.prototype.exec
		let calls = 0
		// A search standing still would hang the worker: past this many calls it throws.
		const spy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, text: string) {
			if (++calls > 100_000) throw new Error("no progress")

			return exec.call(this, text)
		})

		try {
			expect(findInStory(doc, "*", { syntax: "wildcards" })).toEqual([])
			expect(findInStory(doc, "x*", { syntax: "regex" })).toEqual([])
			expect(findInStory(doc, "foo|", { syntax: "regex" })).toEqual([])
			expect(covered(doc, "foo||b", { syntax: "regex" })).toEqual([])
			expect(covered(doc, "(?:foo)?(?=\\p{So})|b", { syntax: "regex" })).toEqual(["b"])
			// Across paragraphs.
			expect(findInStory(doc, "\\u2029{0}", { syntax: "regex" })).toEqual([])
			expect(findInStory(doc, "\\u2029|", { syntax: "regex" })).toHaveLength(1)
		} finally {
			spy.mockRestore()
		}
	})

	it("writes the query that finds a stretch of a document as it is", async () => {
		const session = await sessionOf({ body: `<w:p>${run("a^2")}${TAB}${run("(b)")}${BREAK}${run("c")}</w:p>` })
		const doc = session.state.doc
		const text = findText(doc, 2, 9) ?? ""

		expect(text).toBe("^2\t(b)\n")
		expect(findQuery(text)).toBe("^^2^t(b)^l")
		expect(findQuery(text, "wildcards")).toBe("^^2^t\\(b\\)^l")
		expect(findQuery(text, "regex")).toBe("\\^2\\t\\(b\\)\\n")

		for (const syntax of ["literal", "wildcards", "regex"] as const) {
			expect(findInStory(doc, findQuery(text, syntax) ?? "", { syntax })).toEqual([{ from: 2, to: 9 }])
		}
	})

	it("has no query for an inline object nothing matches, and reads none at an end", async () => {
		const field = '<w:fldSimple w:instr="PAGE"><w:r><w:t>1</w:t></w:r></w:fldSimple>'
		const session = await sessionOf({ body: `<w:p>${run("a")}${field}${run("b")}</w:p>` })

		expect(findText(session.state.doc, 1, 2)).toBe("a")
		expect(findText(session.state.doc, 1, 3)).toBe("a")
		expect(findText(session.state.doc, 2, 3)).toBe("")
		expect(findText(session.state.doc, 2, 4)).toBe("b")
		expect(findText(session.state.doc, 1, 4)).toBeUndefined()
		expect(findQuery(`a${FindChar.other}`)).toBeUndefined()
		expect(findQuery(FindChar.graphic)).toBe("^g")
		expect(findQuery(FindChar.graphic, "regex")).toBeUndefined()
	})

	it("reads marks of zero width as nothing, but has no query across a character of a field", () => {
		const { doc: root, paragraph, field_char, proof_err } = docxSchema.nodes
		const doc = root.create(null, [
			paragraph.create(null, [
				docxSchema.text("a"),
				proof_err.create(),
				docxSchema.text("b"),
				field_char.create(),
				docxSchema.text("c")
			])
		])

		expect(findText(doc, 1, 4)).toBe("ab")
		expect(findText(doc, 1, 6)).toBeUndefined()
		expect(findInStory(doc, "bc")).toEqual([])
	})

	it("finds paragraph marks between paragraphs of one container, and never past a table", async () => {
		const cell = `<w:tc>${p("in")}${p("cell")}</w:tc>`
		const table = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr>${cell}</w:tr></w:tbl>`
		const session = await sessionOf({ body: p("one") + p("") + p("two") + table + p("three") })
		const doc = session.state.doc

		expect(covered(doc, "^p")).toEqual(["|", "|", "|"])
		expect(covered(doc, "e^p^ptw")).toEqual(["e||tw"])
		expect(covered(doc, "in^pcell")).toEqual(["in|cell"])
		expect(covered(doc, "two^pin")).toEqual([])
		expect(covered(doc, "o^p^pt", { syntax: "wildcards" })).toEqual([])
		expect(covered(doc, "e^13^13t", { syntax: "wildcards" })).toEqual(["e||t"])

		const [match] = findInStory(doc, "e^p^ptw")

		if (match === undefined) throw new Error("no match")

		expect(matchHolds(doc, match, "e^p^ptw")).toBe(true)
		expect(matchHolds(doc, match, "e^ptw")).toBe(false)
	})
})

describe("replace with special characters", () => {
	it("removes empty paragraphs (^p^p to ^p) in one undoable step", async () => {
		const session = await sessionOf({ body: p("one") + p("") + p("two") + p("") + p("three") })
		const result = replacing(replaceAll(session.state, "^p^p", "^p"))

		expect(result.count).toBe(2)
		expect(session.dispatch(result.tr)).toBe(true)
		expect(paragraphs(session.state.doc)).toEqual(["one", "two", "three"])
		expect(session.execute({ type: "history.undo" })).toBe(true)
		expect(paragraphs(session.state.doc)).toEqual(["one", "", "two", "", "three"])
	})

	it("keeps the properties of the paragraph a match ends in", async () => {
		const heading = `<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:jc w:val="center"/></w:pPr>${run("two")}</w:p>`
		const session = await sessionOf({ body: p("one") + p("") + heading })
		const before = session.state.doc.child(2).attrs
		const first = session.state.doc.child(0).attrs

		expect(before["styleId"]).toBe("Heading1")

		session.dispatch(replacing(replaceAll(session.state, "^p^p", "^p")).tr)

		const doc = session.state.doc

		expect(paragraphs(doc)).toEqual(["one", "two"])
		expect(doc.child(0).attrs["src"]).toBe(first["src"])
		expect(doc.child(1).attrs["styleId"]).toBe("Heading1")
		expect(doc.child(1).attrs["align"]).toBe(before["align"])
		expect(doc.child(1).attrs["src"]).toBe(before["src"])
		expect(doc.child(1).attrs["src"]).not.toBe(first["src"])

		const [match] = findInStory(session.state.doc, "e^pt")

		if (match === undefined) throw new Error("no match")

		const tr = replaceMatches(session.state, [match], "e^pt", "e^p^pt")

		if (tr === null) throw new Error("nothing replaced")

		session.dispatch(tr)
		expect(paragraphs(session.state.doc)).toEqual(["one", "", "two"])
		expect(session.state.doc.child(0).attrs["src"]).toBe(first["src"])
		expect(session.state.doc.child(2).attrs["styleId"]).toBe("Heading1")
		expect(session.state.doc.child(2).attrs["src"]).toBe(before["src"])
	})

	it("joins paragraphs, and splits them at a ^p in the replacement", async () => {
		const session = await sessionOf({ body: p("a, b, c") + p("d") })

		session.dispatch(replacing(replaceAll(session.state, ", ", "^p")).tr)
		expect(paragraphs(session.state.doc)).toEqual(["a", "b", "c", "d"])

		session.dispatch(replacing(replaceAll(session.state, "^p", " ")).tr)
		expect(paragraphs(session.state.doc)).toEqual(["a b c d"])
	})

	it("weighs a Replace All by the paragraphs its steps copy, those it makes and joins included", async () => {
		const items = (count: number): string => Array.from({ length: count }, (_, k) => `w${k}`).join("; ")
		const row = `<w:tr>${`<w:tc><w:tcPr/>${p(items(26))}</w:tc>`.repeat(10)}</w:tr>`

		for (const { body, query, by, count } of [
			// Joining makes none, and leaves fewer.
			{ body: Array.from({ length: 2700 }, (_, k) => p(`line ${k}`)).join(""), query: "^p", by: " ", count: 2699 },
			// A split makes one.
			{ body: p(items(100)).repeat(50), query: "; ", by: "^p", count: 4950 },
			// One made in a cell is copied by the steps in that cell only.
			{ body: `<w:tbl><w:tblPr/><w:tblGrid/>${row.repeat(24)}</w:tbl>${p("")}`, query: "; ", by: "^p", count: 6000 }
		]) {
			const session = await sessionOf({ body })
			const result = replacing(replaceAll(session.state, query, by))

			expect(result.count).toBe(count)
			expect(result.tr.steps).toHaveLength(count)
		}

		// Every split is copied by the ones after it.
		const session = await sessionOf({ body: p(items(6001)) })

		expect(replaceAll(session.state, "; ", "^p")).toEqual({ refused: "tooLarge" })
	})

	it("replaces each match in one step, recording all of a tracked replacement", async () => {
		const { context } = await openSpec({ body: p("a, b") + p("c, d") })

		context.identity.author = "Ann"
		context.review.tracking = true

		const session = new DocxEditorSession(context, { proof: null })
		const result = replacing(replaceAll(session.state, ", ", "^pnew^p"))

		expect(result.tr.steps).toHaveLength(2)
		expect(session.dispatch(result.tr)).toBe(true)
		expect(paragraphs(session.state.doc)).toEqual(["a, ", "new", "b", "c, ", "new", "d"])

		for (const k of [1, 4]) {
			const made = session.state.doc.child(k)

			expect(made.attrs["src"]).toBe(-1)
			expect(paragraphChange(made)?.inserted?.author).toBe("Ann")
			expect(docxSchema.marks.insertion.isInSet(made.firstChild?.marks ?? [])).toBeDefined()
		}
	})

	it("gives the part of a content control a replacement splits off an identity of its own", async () => {
		const session = await sessionOf({
			body: `<w:p><w:sdt><w:sdtPr><w:id w:val="9"/></w:sdtPr><w:sdtContent>${run("rich foo")}</w:sdtContent></w:sdt>${run(" end")}</w:p>`
		})

		session.dispatch(replacing(replaceAll(session.state, "foo", "a^pb")).tr)
		expect(paragraphs(session.state.doc)).toEqual(["rich a", "b end"])

		const controls = [0, 1].map(k => docxSchema.marks.content_control.isInSet(session.state.doc.child(k).firstChild?.marks ?? []))

		expect(controls[0]?.attrs["src"]).toBeGreaterThanOrEqual(0)
		expect(controls[1]?.attrs["src"]).toBe(-1)
	})

	it("inserts tabs and line breaks as the document's own", async () => {
		const session = await sessionOf({ body: `<w:p>${run("a")}${TAB}${run("b")}</w:p>` })

		session.dispatch(replacing(replaceAll(session.state, "^t", " ^l ")).tr)
		expect(nodeText(session.state.doc.child(0))).toBe("a \n b")

		session.dispatch(replacing(replaceAll(session.state, "\\n", "\\t", { syntax: "regex" })).tr)
		expect(nodeText(session.state.doc.child(0))).toBe("a \t b")
	})

	it("inserts a caret and a digit that make no character as typed", async () => {
		const session = await sessionOf({ body: p("5 m2, 6 m2 end") + p("CO2") })
		const result = replacing(replaceAll(session.state, "m2", "m^2"))

		expect(result.count).toBe(2)
		expect(session.dispatch(result.tr)).toBe(true)
		expect(session.dispatch(replacing(replaceAll(session.state, "CO2", "CO^2")).tr)).toBe(true)
		expect(paragraphs(session.state.doc)).toEqual(["5 m^2, 6 m^2 end", "CO^2"])
		expect(covered(session.state.doc, "m^2")).toEqual(["m^2", "m^2"])
	})

	it("replaces what a wildcard set's special characters stand for", async () => {
		const spaced = `<w:p>${run("A better ")}${TAB}${run(" letter")}</w:p>`
		const session = await sessionOf({ body: spaced + p("Send the report ") + p("end") })
		const syntax = "wildcards"

		session.dispatch(replacing(replaceAll(session.state, "[^t ]{2,}", " ", { syntax })).tr)
		expect(paragraphs(session.state.doc)).toEqual(["A better letter", "Send the report ", "end"])

		session.dispatch(replacing(replaceAll(session.state, "([ ^t]{1,})(^013)", "\\2", { syntax })).tr)
		expect(paragraphs(session.state.doc)).toEqual(["A better letter", "Send the report", "end"])

		session.dispatch(replacing(replaceAll(session.state, "[^13^t]", "+", { syntax })).tr)
		expect(paragraphs(session.state.doc)).toEqual(["A better letter+Send the report+end"])
	})

	it("strips the characters outside a range of codes and nothing else", async () => {
		const session = await sessionOf({ body: p("Hello, world 10.5 (a) - caf\u00E9 \u4E00^") + p("end") })

		session.dispatch(replacing(replaceAll(session.state, "[!^1-^127]", "", { syntax: "wildcards" })).tr)
		expect(paragraphs(session.state.doc)).toEqual(["Hello, world 10.5 (a) - caf ^", "end"])
	})

	it("puts groups back in the order a replacement gives, keeping their formatting", async () => {
		const body = `<w:p>${run("Smith ")}<w:r><w:rPr><w:b/></w:rPr><w:t>John</w:t></w:r>${run(" and Doe Jane")}</w:p>`
		const session = await sessionOf({ body })

		session.dispatch(replacing(replaceAll(session.state, "(<[A-Z][a-z]@>) (<[A-Z][a-z]@>)", "\\2 \\1", { syntax: "wildcards" })).tr)
		expect(nodeText(session.state.doc.child(0))).toBe("John Smith and Jane Doe")

		const [john] = findInStory(session.state.doc, "John", { caseSensitive: true })

		if (john === undefined) throw new Error("not moved")

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, john.from, john.to)))
		expect(session.snapshot().formats.bold).toBe("on")

		session.dispatch(replacing(replaceAll(session.state, "(\\w+) and", "$1 \\& [&]", { syntax: "regex" })).tr)
		expect(nodeText(session.state.doc.child(0))).toBe("John Smith & [Smith and] Jane Doe")

		session.dispatch(replacing(replaceAll(session.state, "Jane", "<^&>")).tr)
		expect(nodeText(session.state.doc.child(0))).toBe("John Smith & [Smith and] <Jane> Doe")
	})

	it("replaces one match across paragraphs, and a group spanning them as its text", async () => {
		const session = await sessionOf({ body: p("alpha") + p("beta") })
		const matches = findInStory(session.state.doc, "(a^13b)", { syntax: "wildcards" })

		expect(matches).toHaveLength(1)

		const tr = replaceMatches(session.state, matches, "(a^13b)", "[\\1]", { syntax: "wildcards" })

		if (tr === null) throw new Error("nothing replaced")

		session.dispatch(tr)
		expect(paragraphs(session.state.doc)).toEqual(["alph[a", "b]eta"])
	})

	it("replaces wildcard matches within paragraphs in few steps", async () => {
		const session = await sessionOf({ body: p("colour one") + p("two") + p("colour three") + p("colour four") })
		const result = replacing(replaceAll(session.state, "colo?r", "color", { syntax: "wildcards" }))

		expect(result.count).toBe(3)
		expect(result.tr.steps.length).toBeLessThan(result.count)
		session.dispatch(result.tr)
		expect(paragraphs(session.state.doc)).toEqual(["color one", "two", "color three", "color four"])
	})

	it("never takes an inline object into a regular expression's match", async () => {
		const field = '<w:fldSimple w:instr="PAGE"><w:r><w:t>1</w:t></w:r></w:fldSimple>'
		const session = await sessionOf({ body: `<w:p>${run("a (b ")}${field}${run(" c) (d) e")}</w:p>` })
		const atoms = (doc: Node): number => {
			let count = 0

			doc.descendants(node => {
				if (node.isInline && !node.isText) count++

				return true
			})

			return count
		}
		const before = atoms(session.state.doc)

		expect(before).toBeGreaterThan(0)
		expect(covered(session.state.doc, "\\(.*\\)", { syntax: "regex" })).toEqual(["(d)"])

		session.dispatch(replacing(replaceAll(session.state, "\\([^)]*\\)", "", { syntax: "regex" })).tr)
		expect(atoms(session.state.doc)).toBe(before)

		session.dispatch(replacing(replaceAll(session.state, "[\\s\\S]+", "x", { syntax: "regex" })).tr)
		expect(atoms(session.state.doc)).toBe(before)
	})

	it("judges a match across paragraphs in the whole run it was found in", async () => {
		const session = await sessionOf({ body: p("x") + p("ab") + p("y") })
		const query = "(?<=\\u2029)ab(?=\\u2029)"
		const matches = findInStory(session.state.doc, query, { syntax: "regex" })

		expect(matches).toHaveLength(1)

		const [match] = matches

		if (match === undefined) throw new Error("no match")

		expect(matchHolds(session.state.doc, match, query, { syntax: "regex" })).toBe(true)

		const tr = replaceMatches(session.state, matches, query, "cd", { syntax: "regex" })

		if (tr === null) throw new Error("nothing replaced")

		session.dispatch(tr)
		expect(paragraphs(session.state.doc)).toEqual(["x", "cd", "y"])
	})

	it("records the changes when tracked", async () => {
		const opened = await openSpec({ body: p("one") + p("two") })

		opened.context.identity.author = "Ann"
		opened.context.review.tracking = true

		const session = new DocxEditorSession(opened.context)

		expect(session.dispatch(replacing(replaceAll(session.state, "e^pt", "e t")).tr)).toBe(true)

		let inserted = ""

		session.state.doc.descendants(node => {
			if (node.isText && node.marks.some(mark => mark.type.name === "insertion")) inserted += node.text ?? ""

			return true
		})

		expect(inserted).toBe("e t")
	})
})
