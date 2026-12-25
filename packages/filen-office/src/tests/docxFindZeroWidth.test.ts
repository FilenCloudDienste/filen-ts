import type { Node } from "prosemirror-model"
import { describe, expect, it } from "vitest"
import { DocxEditorSession, findInStory, matchHolds, replaceAll, replaceMatches, type StoryFindOptions } from "@filen/office/core/docx/edit"
import { saveDocx } from "@filen/office/core/docx/write"
import { markerKeys, openBytes, openSpec, sessionOf, type Opened } from "./docxEditFixtures"
import { p } from "./docxSynthetic"

// Find and replace over inline atoms that show nothing: range markers, comment references, Word's bookkeeping.

const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
const BOOKMARK = '<w:bookmarkStart w:id="0" w:name="_GoBack"/><w:bookmarkEnd w:id="0"/>'
const PROOF = '<w:proofErr w:type="spellStart"/>'
const RENDERED = "<w:r><w:lastRenderedPageBreak/></w:r>"
const COMMENT_START = '<w:commentRangeStart w:id="0"/>'
const COMMENT_END = '<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>'
const COMMENTS = `<w:comment w:id="0" w:author="Bob" w:initials="B">${p("note")}</w:comment>`
const para = (...content: string[]): string => `<w:p>${content.join("")}</w:p>`

const ATOMS: readonly (readonly [string, string])[] = [
	["a bookmark", para(run("say hello "), BOOKMARK, run("world now"))],
	["a proofing mark", para(run("say hello "), PROOF, run("world now"))],
	["a recorded page break", para(run("say hello "), RENDERED, run("world now"))],
	["the end of a comment and its reference", para(COMMENT_START, run("say hello "), COMMENT_END, run("world now"))],
	["all of them", para(COMMENT_START, run("say hello "), BOOKMARK, PROOF, RENDERED, COMMENT_END, run("world now"))]
]

async function opened(body: string, tracking: boolean): Promise<{ readonly file: Opened; readonly session: DocxEditorSession }> {
	const file = await openSpec({ body, comments: COMMENTS })

	file.context.identity.author = "Ann"
	file.context.review.tracking = tracking

	return { file, session: new DocxEditorSession(file.context) }
}

// The text no tracked change deleted.
function textLeft(doc: Node): string {
	let out = ""

	doc.descendants(node => {
		if (node.isText && !node.marks.some(mark => mark.type.name === "deletion")) out += node.text ?? ""

		return true
	})

	return out
}

function found(doc: Node, query: string, options: StoryFindOptions = {}): string[] {
	return findInStory(doc, query, options).map(match => doc.textBetween(match.from, match.to))
}

// The document replacing `query` leaves, by a Replace of each match or by Replace All.
function replaced(session: DocxEditorSession, all: boolean, query: string, replacement: string, options: StoryFindOptions = {}): Node {
	const result = replaceAll(session.state, query, replacement, options)
	const tr = all
		? result !== null && "tr" in result
			? result.tr
			: null
		: replaceMatches(session.state, findInStory(session.state.doc, query, options), query, replacement, options)

	if (tr === null) throw new Error("nothing replaced")

	expect(session.dispatch(tr)).toBe(true)

	return session.state.doc
}

describe("finding text around atoms of zero width", () => {
	it.each(ATOMS)("matches across %s", async (_, body) => {
		const { doc } = (await opened(body, false)).session.state
		const [match, ...rest] = findInStory(doc, "hello world")

		if (match === undefined) throw new Error("no match")

		expect(rest).toEqual([])
		expect(doc.textBetween(match.from, match.to)).toBe("hello world")
		expect(matchHolds(doc, match, "hello world")).toBe(true)
		expect(matchHolds(doc, { from: match.from, to: match.to - 1 }, "hello world")).toBe(false)
		expect(found(doc, "hello^wworld")).toEqual(["hello world"])
		expect(found(doc, "o ?orl", { syntax: "wildcards" })).toEqual(["o worl"])
	})

	it("takes in no atom at either end of a match", async () => {
		const session = await sessionOf({ body: para(run("a "), BOOKMARK, run("word"), PROOF, RENDERED, run(" b")) })
		const doc = session.state.doc
		const [match] = findInStory(doc, "word")

		expect(match).toEqual({ from: 5, to: 9 })
		expect(match !== undefined && matchHolds(doc, match, "word")).toBe(true)
		expect(findInStory(doc, "a ")).toEqual([{ from: 1, to: 3 }])
	})

	it("judges a whole word by the text on both sides of an atom", async () => {
		const { doc } = (await sessionOf({ body: para(run("over"), BOOKMARK, run("time over "), PROOF, run("time")) })).state

		expect(findInStory(doc, "over", { wholeWord: true })).toHaveLength(1)
		expect(found(doc, "overtime", { wholeWord: true })).toEqual(["overtime"])
	})

	it("composes a character whose parts an atom separates", async () => {
		const { doc } = (await sessionOf({ body: para(run("un cafe"), BOOKMARK, run("\u0301 noir")) })).state
		const [match] = findInStory(doc, "caf\u00e9")

		expect(match).toEqual({ from: 4, to: 11 })
		expect(match !== undefined && matchHolds(doc, match, "caf\u00e9")).toBe(true)
		expect(found(doc, "\u00e9 noir")).toEqual(["e\u0301 noir"])
	})

	it("finds a paragraph mark after an atom ending the paragraph", async () => {
		const session = await sessionOf({ body: para(run("one"), BOOKMARK) + para(PROOF, run("two")) })
		const markers = markerKeys(session.state.doc)
		const [match] = findInStory(session.state.doc, "e^pt")

		expect(match !== undefined && matchHolds(session.state.doc, match, "e^pt")).toBe(true)

		const doc = replaced(session, true, "e^pt", "e t")

		expect(doc.childCount).toBe(1)
		expect(doc.textContent).toBe("one two")
		expect(markerKeys(doc)).toEqual(markers)
	})
})

describe("replacing text around atoms of zero width", () => {
	const REPLACEMENTS: readonly (readonly [string, string, string, StoryFindOptions])[] = [
		["hello world", "bye moon", "say bye moon now", {}],
		["hello world", "", "say  now", {}],
		["hello world", "^&!", "say hello world! now", {}],
		["hello world", "^&^&", "say hello worldhello world now", {}],
		["(hello) (world)", "\\2 \\1", "say world hello now", { syntax: "wildcards" }],
		["(hello )(world)", "\\1\\1", "say hello hello  now", { syntax: "wildcards" }]
	]

	for (const tracking of [false, true]) {
		for (const all of [false, true]) {
			it.each(ATOMS)(`keeps every marker once over %s (${all ? "all" : "each"}${tracking ? ", tracked" : ""})`, async (_, body) => {
				for (const [query, replacement, text, options] of REPLACEMENTS) {
					const { file, session } = await opened(body, tracking)
					const before = session.state.doc
					const markers = markerKeys(before)
					const doc = replaced(session, all, query, replacement, options)

					expect(textLeft(doc), replacement).toBe(text)
					expect(markerKeys(doc), replacement).toEqual(markers)

					const saved = await saveDocx({ pkg: file.pkg, context: file.context, sessions: [session] })

					if (saved.bytes === undefined) throw new Error("not saved")

					const again = new DocxEditorSession((await openBytes(saved.bytes)).context)

					expect(textLeft(again.state.doc), replacement).toBe(text)
					expect(markerKeys(again.state.doc), replacement).toHaveLength(markers.length)
					expect(session.execute({ type: "history.undo" })).toBe(true)
					expect(session.state.doc.eq(before), replacement).toBe(true)
				}
			})
		}
	}

	// Each: the paragraph, the query and what replaces it, and the text left with the comment's anchors shown as [, ]
	// and * (an anchor a match held goes to its start).
	const KEPT: readonly (readonly [string, string, string, string, StoryFindOptions])[] = [
		// The two ends of the range in two matches, text between them staying.
		[para(run("Foo."), COMMENT_START, run(" Bar is long."), COMMENT_END, run(" Baz")), ". ", ".", "Foo[.Bar is long]*.Baz", {}],
		[
			para(run("Acme "), COMMENT_START, run("Corp shall pay Acme "), COMMENT_END, run("Corp now")),
			"Acme Corp",
			"Beta Ltd",
			"[Beta Ltd shall pay ]*Beta Ltd now",
			{}
		],
		// Part of the commented text put back.
		[
			para(run("say hel"), COMMENT_START, run("lo wo"), COMMENT_END, run("rld now")),
			"(hello) (world)",
			"\\1",
			"say hel[lo]* now",
			{ syntax: "wildcards" }
		],
		[
			para(run("say hel"), COMMENT_START, run("lo wo"), COMMENT_END, run("rld now")),
			"(hello) (world)",
			"\\2",
			"say [wo]*rld now",
			{ syntax: "wildcards" }
		],
		// A group inside another one: the outer one's copy holds the range as it is.
		[
			para(run("due 12"), COMMENT_START, COMMENT_END, run("/25 now")),
			"((12)/25)",
			"\\1.\\2",
			"due 12[]*/25.12 now",
			{ syntax: "wildcards" }
		],
		[
			para(run("due 1"), COMMENT_START, run("2/25/2"), COMMENT_END, run("026 now")),
			"(12/(25)/2026)",
			"\\2.\\1",
			"due 25.1[2/25/2]*026 now",
			{ syntax: "wildcards" }
		]
	]

	function shown(doc: Node): string {
		return doc.textBetween(0, doc.content.size, "", node => {
			if (node.type.name === "comment_ref") return "*"

			return node.type.name === "marker" ? (String(node.attrs["kind"]).endsWith("Start") ? "[" : "]") : ""
		})
	}

	async function reopened(file: Opened, session: DocxEditorSession): Promise<{ readonly doc: Node; readonly comments: number }> {
		const saved = await saveDocx({ pkg: file.pkg, context: file.context, sessions: [session] })

		if (saved.bytes === undefined) throw new Error("not saved")

		const again = await openBytes(saved.bytes)

		return { doc: new DocxEditorSession(again.context).state.doc, comments: again.model.comments.length }
	}

	it("keeps a comment whole while any of the text it is on stays", async () => {
		for (const [body, query, replacement, text, options] of KEPT) {
			for (const all of [false, true]) {
				const { file, session } = await opened(body, false)
				const before = session.state.doc
				const doc = replaced(session, all, query, replacement, options)

				expect(shown(doc)).toBe(text)

				const again = await reopened(file, session)

				expect(shown(again.doc)).toBe(text)
				expect(again.comments).toBe(1)
				expect(session.execute({ type: "history.undo" })).toBe(true)
				expect(session.state.doc.eq(before)).toBe(true)
			}
		}
	})

	// The paragraph with a range marked [ and ] (a comment's reference after it), what replaces the
	// date in it, and what is left, for a bookmark and for a comment ("" where all of its text went).
	const DATE = "([0-9]{2})/([0-9]{2})/([0-9]{4})"
	const GROUPS: readonly (readonly [string, string, string, string])[] = [
		// On the text of a group.
		["due 12/[25]/2026 now", "\\1/\\2/\\3", "due 12/[25]/2026 now", "due 12/[25]*/2026 now"],
		["due 12/[25]/2026 now", "\\2.\\1.\\3", "due [25].12.2026 now", "due [25]*.12.2026 now"],
		["due 12/[25]/2026 now", "\\2+\\2", "due [25+25] now", "due [25+25]* now"],
		["due 12/[25]/2026 now", "\\1", "due []12 now", ""],
		// On more than a group.
		["due 12[/25/]2026 now", "\\1-\\2-\\3", "due 12-[25]-2026 now", "due 12-[25]*-2026 now"],
		["due 1[2/25]/2026 now", "\\1.\\2.\\3", "due 1[2.25].2026 now", "due 1[2.25]*.2026 now"],
		["due 1[2/2]5/2026 now", "\\3.\\2", "due 2026.[2]5 now", "due 2026.[2]*5 now"],
		// Its ends in groups put back the other way round.
		["due 1[2/2]5/2026 now", "\\2.\\1", "due [25.12] now", "due [25.12]* now"],
		["due 1[2/2]5/2026 now", "\\2.\\1.\\2", "due [25.12.25] now", "due [25.12.25]* now"],
		["due 1[2/25/20]26 now", "\\3-\\2-\\1", "due [2026-25-12] now", "due [2026-25-12]* now"],
		// One end in a group, with others the range is on put back on the wrong side of it.
		["due 1[2/25/]2026 now", "\\2.\\1", "due [25.12] now", "due [25.12]* now"],
		["due [12/2]5/2026 now", "\\2.\\1", "due [25.12] now", "due [25.12]* now"],
		["[due 12/2]5/2026 now", "\\2.\\1", "[due 25.12] now", "[due 25.12]* now"],
		["due 1[2/25/2026 now]", "\\3.\\2.\\1", "due [2026.25.12 now]", "due [2026.25.12 now]*"],
		// Only a second copy of one the range is on already.
		["due 1[2/2]5/2026 now", "\\1.\\2.\\1", "due 1[2.2]5.12 now", "due 1[2.2]*5.12 now"],
		["due [12/2]5/2026 now", "\\2.\\2", "due [2]5.25 now", "due [2]*5.25 now"],
		// Only one end in the match.
		["[due 12/25]/2026 now", "\\3.\\1", "[due 2026.12] now", "[due 2026.12]* now"],
		["due 12/[25/2026 now]", "\\2.\\1", "due [25.12 now]", "due [25.12 now]*"],
		// On no text: with the text of a group next to it, else gone with what was around it.
		["due 12/25[]/2026 now", "\\1.\\2.\\3", "due 12.25[].2026 now", "due 12.25[]*.2026 now"],
		["due 12/[]25/2026 now", "\\2.\\1", "due []25.12 now", "due []*25.12 now"],
		["due 12/[]25/2026 now", "\\1", "due []12 now", ""]
	]

	it("keeps a range on the text of the groups a replace puts back", async () => {
		const body = (text: string, start: string, end: string): string =>
			para(...text.split(/([[\]])/).map(part => (part === "[" ? start : part === "]" ? end : part === "" ? "" : run(part))))

		for (const [text, replacement, bookmark, comment] of GROUPS) {
			for (const [start, end, left] of [
				['<w:bookmarkStart w:id="0" w:name="day"/>', '<w:bookmarkEnd w:id="0"/>', bookmark],
				[COMMENT_START, COMMENT_END, comment]
			] as const) {
				for (const all of [false, true]) {
					const { file, session } = await opened(body(text, start, end), false)
					const before = session.state.doc
					const doc = replaced(session, all, DATE, replacement, { syntax: "wildcards" })
					const again = await reopened(file, session)
					const which = `${text} ${replacement}`

					expect(shown(doc), which).toBe(left === "" ? "due 12 now" : left)
					expect(shown(again.doc), which).toBe(left === "" ? "due 12 now" : left)
					// One with no anchor in the file from the start stays in it.
					expect(again.comments, which).toBe(left === "" ? 0 : 1)
					expect(session.execute({ type: "history.undo" })).toBe(true)
					expect(session.state.doc.eq(before)).toBe(true)
				}
			}
		}
	})

	it("keeps a comment on text put back together with a paragraph mark", async () => {
		const body = para(run("say o"), COMMENT_START, run("ne"), COMMENT_END) + p("two now")

		for (const tracking of [false, true]) {
			for (const all of [false, true]) {
				const { file, session } = await opened(body, tracking)
				const markers = markerKeys(session.state.doc)
				const doc = replaced(session, all, "one^ptwo", "^&!")

				if (!tracking) expect(doc.children.map(shown)).toEqual(["say [one]*", "two! now"])

				expect(markerKeys(doc)).toEqual(markers)
				expect((await reopened(file, session)).comments).toBe(1)
			}
		}
	})

	it("takes a comment along with all of the text it is on, but no bookmark", async () => {
		const inOne = para(run("the "), COMMENT_START, run("Ac"), BOOKMARK, run("me"), COMMENT_END, run(" Corp"))
		const inTwo = para(run("a"), COMMENT_START, run("bb"), BOOKMARK, COMMENT_END, run("a"))

		for (const [body, query, text] of [
			[inOne, "the Acme Corp", "X"],
			[inTwo, "(ab)|(ba)", "XX"]
		] as const) {
			for (const all of [false, true]) {
				const { file, session } = await opened(body, false)
				const before = session.state.doc
				const doc = replaced(session, all, query, "X", { syntax: "regex" })

				expect(doc.textContent).toBe(text)
				expect(markerKeys(doc)).toEqual(markerKeys(before).filter(key => !key.startsWith("comment")))
				expect((await reopened(file, session)).comments).toBe(0)
				expect(session.execute({ type: "history.undo" })).toBe(true)
				expect(session.state.doc.eq(before)).toBe(true)
			}
		}
	})

	it("keeps a comment on the author's own insertion a tracked replace puts back", async () => {
		const own = `<w:ins w:id="9" w:author="Ann" w:date="2025-01-01T00:00:00Z">${run("hello ")}</w:ins>`

		for (const all of [false, true]) {
			const { file, session } = await opened(para(run("say "), COMMENT_START, own, COMMENT_END, run("world now")), true)
			const markers = markerKeys(session.state.doc)
			const doc = replaced(session, all, "hello world", "^&")

			expect(textLeft(doc)).toBe("say hello world now")
			expect(markerKeys(doc)).toEqual(markers)
			expect((await reopened(file, session)).comments).toBe(1)
		}
	})

	it("leaves the atoms of text a tracked replace puts back where they were", async () => {
		for (const [, body] of ATOMS) {
			for (const all of [false, true]) {
				const { session } = await opened(body, true)
				const before = shown(session.state.doc)
				const size = session.state.doc.content.size
				const doc = replaced(session, all, "hello world", "^&!")

				expect(shown(doc)).toBe(before.replace("world", "worldhello world!"))
				expect(doc.content.size).toBe(size + "hello world!".length)
			}
		}
	})

	it("replaces around a comment reference deleted between live text", async () => {
		const deleted = '<w:del w:id="9" w:author="Bob" w:date="2025-01-01T00:00:00Z"><w:r><w:commentReference w:id="0"/></w:r></w:del>'
		const body = para(COMMENT_START, run("say hello "), '<w:commentRangeEnd w:id="0"/>', deleted, run("world now"))

		for (const tracking of [false, true]) {
			for (const all of [false, true]) {
				const { session } = await opened(body, tracking)
				const markers = markerKeys(session.state.doc)
				const doc = replaced(session, all, "hello world", "bye")

				expect(textLeft(doc)).toBe("say bye now")
				expect(markerKeys(doc)).toEqual(markers)
			}
		}
	})

	it("leaves a match across the edge of an editable range alone in a protected document", async () => {
		const session = await sessionOf({
			body: para(run("hello "), '<w:permStart w:id="3" w:edGrp="everyone"/>', run("world hello world"), '<w:permEnd w:id="3"/>'),
			settings: '<w:documentProtection w:edit="readOnly" w:enforcement="1"/>'
		})
		const result = replaceAll(session.state, "hello world", "X")

		if (result === null || !("tr" in result)) throw new Error("nothing replaced")

		expect(result.count).toBe(1)
		expect(session.dispatch(result.tr)).toBe(true)
		expect(session.state.doc.textContent).toBe("hello world X")
	})
})
