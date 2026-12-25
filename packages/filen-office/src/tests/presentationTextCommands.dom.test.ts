// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { EditorState, TextSelection, type Transaction } from "prosemirror-state"
import {
	changeLevel,
	clearFormatting,
	horizontalMove,
	insertLineBreak,
	pastedSlice,
	selectAllIn,
	selectionRunProps,
	setBullet,
	setHyperlink,
	setRunProps,
	stepFontSize,
	steppedSize,
	tabKey,
	toggleBaseline,
	toggleRunFlag,
	toggleUnderline,
	DEFAULT_BULLET,
	DEFAULT_NUMBERING,
	type PastedElement,
	type TextCommand,
	type TextDefaults
} from "../core/presentation/edit/commands/text"
import { slideRef, type TextBody } from "../core/presentation/model"
import { RUN_MARK, bodyToDoc, docToBody, presentationTextSchema } from "../core/presentation/text/schema"
import { safeClipboardHtml } from "../react/docx/edit/clipboard"

// The ribbon's and the keyboard's text commands over the editing schema: run properties on a selection (the word
// at a caret, the next typing otherwise), toggles that read what the inheritance chain shows, bullets and levels,
// links limited to the allowed schemes, and pasted HTML read back as paragraphs with the caret's formatting.

const BODY: TextBody = {
	bodyPr: {},
	paragraphs: [
		{ pPr: {}, runs: [{ kind: "r", text: "Hello world", rPr: { lang: "en-GB" } }] },
		{ pPr: { lvl: 1 }, runs: [{ kind: "r", text: "Second", rPr: { b: true } }] },
		{ pPr: {}, runs: [], endRPr: { sz: 2000 } }
	]
}

function state(body: TextBody = BODY, from?: number, to?: number): EditorState {
	const { doc } = bodyToDoc(body)
	const base = EditorState.create({ doc, schema: presentationTextSchema })

	return from === undefined ? base : base.apply(base.tr.setSelection(TextSelection.create(doc, from, to ?? from)))
}

function run(command: TextCommand, start: EditorState): EditorState {
	let next = start

	command(start, (tr: Transaction) => {
		next = start.apply(tr)
	})

	return next
}

function body(next: EditorState, source: TextBody = BODY): TextBody {
	const { origins } = bodyToDoc(source)

	return docToBody(next.doc, source, origins)
}

// Titles are bold by inheritance at level 0 in this chain.
const BOLD_TITLE: TextDefaults = { paragraph: level => (level === 0 ? { defRPr: { b: true, sz: 4400 } } : { defRPr: { sz: 2800 } }) }

describe("presentation text commands", () => {
	it("bold toggles off where the chain makes the text bold, and on where any run is not", () => {
		const off = run(toggleRunFlag("b", BOLD_TITLE), state(BODY, 1, 6))

		expect(body(off).paragraphs[0]?.runs).toEqual([
			{ kind: "r", text: "Hello", rPr: { lang: "en-GB", b: false } },
			{ kind: "r", text: " world", rPr: { lang: "en-GB" } }
		])

		// Across a non-bold and a bold run: everything bold.
		const on = run(toggleRunFlag("b"), state(BODY, 7, 17))

		expect(body(on).paragraphs[0]?.runs.at(-1)).toEqual({ kind: "r", text: "world", rPr: { lang: "en-GB", b: true } })
		expect(body(on).paragraphs[1]?.runs).toEqual([{ kind: "r", text: "Second", rPr: { b: true } }])
	})

	it("a caret inside a word formats the word; at a word's edge it formats what is typed next", () => {
		const word = run(toggleUnderline(), state(BODY, 3))

		expect(body(word).paragraphs[0]?.runs[0]).toEqual({ kind: "r", text: "Hello", rPr: { lang: "en-GB", u: "sng" } })

		const edge = run(setRunProps({ i: true }), state(BODY, 6))

		expect(edge.storedMarks?.[0]?.attrs["rPr"]).toEqual({ lang: "en-GB", i: true })
		expect(body(edge).paragraphs[0]?.runs).toHaveLength(1)
	})

	it("a caret in a script without spaces formats one word, and a word move stops at the next word", () => {
		// Chinese: 我们|喜欢|学习; Thai: สวัสดี|ครับ (the engine's word dictionaries split them).
		for (const [text, caret, word, rest] of [
			["我们喜欢学习", 3, "喜欢", "学习"],
			["สวัสดีครับ", 3, "สวัสดี", "ครับ"]
		] as const) {
			const source: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text, rPr: {} }] }] }
			const bold = run(setRunProps({ b: true }), state(source, 1 + caret))

			expect(body(bold, source).paragraphs[0]?.runs.find(r => r.kind === "r" && r.rPr.b === true)).toEqual({
				kind: "r",
				text: word,
				rPr: { b: true }
			})

			const moved = run(horizontalMove(1, "word", false), state(source, 1 + caret))

			expect(moved.selection.head - 1, text).toBe(text.length - rest.length)

			const back = run(horizontalMove(-1, "word", false), moved)

			expect(back.selection.head - 1, text).toBe(text.indexOf(word))
		}
	})

	it("Latin words keep their apostrophes and underscores, and a word of astral letters is one word", () => {
		const text = "dogs' don’t foo_bar 𝐀𝐁𝐂 x"
		const source: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text, rPr: {} }] }] }
		const words = [...text.matchAll(/\S+/gu)]

		// A caret two code units in: inside each word, between whole code points.
		for (const match of words.filter(word => word[0].length > 2)) {
			const at = match.index + 2
			const bold = run(setRunProps({ b: true }), state(source, 1 + at))

			expect(body(bold, source).paragraphs[0]?.runs.find(r => r.kind === "r" && r.rPr.b === true)).toEqual({
				kind: "r",
				text: match[0],
				rPr: { b: true }
			})
		}

		let caret = state(source, 1)
		const stops: number[] = []

		for (let i = 0; i < words.length; i++) {
			caret = run(horizontalMove(1, "word", false), caret)
			stops.push(caret.selection.head - 1)
		}

		expect(stops).toEqual(words.map(match => match.index + match[0].length))
	})

	it("a mark after a symbol is not a word character, so a word move never lands inside an emoji", () => {
		// U+FE0F (a variation selector) and U+20E3 (an enclosing keycap) are marks after a symbol, not a letter.
		for (const [text, before, after] of [
			["hi \u2764\uFE0F there", "hi ", "there"],
			["go #\uFE0F\u20E3 now", "go ", "now"]
		] as const) {
			const source: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text, rPr: {} }] }] }
			const afterStart = text.length - after.length
			const back = run(horizontalMove(-1, "word", false), state(source, 1 + afterStart))

			expect(back.selection.head - 1, text).toBe(0)

			const forward = run(horizontalMove(1, "word", false), state(source, 1 + before.length - 1))

			expect(forward.selection.head - 1, text).toBe(text.length)

			// Every word stop, both ways, is a grapheme boundary.
			const boundaries = new Set([...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map(g => g.index))

			boundaries.add(text.length)

			for (let at = 0; at <= text.length; at++) {
				if (!boundaries.has(at)) continue

				for (const direction of [1, -1] as const) {
					const stop = run(horizontalMove(direction, "word", false), state(source, 1 + at)).selection.head - 1

					expect(boundaries.has(stop), `${text} ${at} ${direction}`).toBe(true)
				}
			}
		}
	})

	it("an empty paragraph's mark takes the format, so the line shows it", () => {
		const next = run(setRunProps({ sz: 3600 }), state(BODY, 22))

		expect(body(next).paragraphs[2]?.endRPr).toEqual({ sz: 3600 })
	})

	it("font size steps through PowerPoint's list from what the text shows", () => {
		expect(steppedSize(18, 1)).toBe(20)
		expect(steppedSize(10.5, -1)).toBe(10)
		expect(steppedSize(96, 1)).toBe(100)
		expect(steppedSize(8, -1)).toBe(1)

		const grown = run(stepFontSize(1, BOLD_TITLE), state(BODY, 1, 12))

		expect(body(grown).paragraphs[0]?.runs[0]).toEqual({ kind: "r", text: "Hello world", rPr: { lang: "en-GB", sz: 4800 } })
	})

	it("superscript sets PowerPoint's offset and toggles off; clear formatting keeps only the language", () => {
		const raised = run(toggleBaseline("super"), state(BODY, 1, 6))

		expect(body(raised).paragraphs[0]?.runs[0]).toEqual({ kind: "r", text: "Hello", rPr: { lang: "en-GB", baseline: 30_000 } })

		const back = run(toggleBaseline("super"), raised.apply(raised.tr.setSelection(TextSelection.create(raised.doc, 1, 6))))

		expect(body(back).paragraphs[0]?.runs[0]).toEqual({ kind: "r", text: "Hello world", rPr: { lang: "en-GB" } })

		const cleared = run(clearFormatting(), state(BODY, 1, 20))

		expect(body(cleared).paragraphs[1]?.runs).toEqual([{ kind: "r", text: "Second", rPr: {} }])
	})

	it("bullets toggle with PowerPoint's hanging indent, numbering replaces bullets, and off removes the indent", () => {
		const on = run(setBullet(DEFAULT_BULLET), state(BODY, 2))

		expect(body(on).paragraphs[0]?.pPr).toEqual({ bullet: DEFAULT_BULLET, marL: 342900, indent: -342900 })

		const numbered = run(setBullet(DEFAULT_NUMBERING), on.apply(on.tr.setSelection(TextSelection.create(on.doc, 2))))

		expect(body(numbered).paragraphs[0]?.pPr).toMatchObject({ bullet: DEFAULT_NUMBERING })

		const off = run(setBullet(DEFAULT_NUMBERING), numbered.apply(numbered.tr.setSelection(TextSelection.create(numbered.doc, 2))))

		expect(body(off).paragraphs[0]?.pPr).toEqual({ bullet: { kind: "none" }, marL: 0, indent: 0 })
	})

	it("levels go up and down within 0–8; Tab at a paragraph's start indents, inside it types a tab", () => {
		const down = run(changeLevel(1), state(BODY, 1))

		expect(body(down).paragraphs[0]?.pPr).toEqual({ lvl: 1 })

		const up = run(changeLevel(-1), state(BODY, 14))

		expect(body(up).paragraphs[1]?.pPr).toEqual({})

		const tabbed = run(tabKey(1), state(BODY, 4))

		expect(body(tabbed).paragraphs[0]?.runs[0]).toMatchObject({ text: "Hel\tlo world" })
		expect(changeLevel(-1)(state(BODY, 1))).toBe(false)
	})

	it("a paragraph already at the level limit keeps its pPr when the rest of a mixed selection moves", () => {
		const bulleted: TextBody = {
			bodyPr: {},
			paragraphs: [
				{ pPr: { bullet: DEFAULT_BULLET, marL: 342_900, indent: -342_900 }, runs: [{ kind: "r", text: "Top", rPr: {} }] },
				{ pPr: { lvl: 1 }, runs: [{ kind: "r", text: "Sub", rPr: {} }] }
			]
		}
		const up = body(run(changeLevel(-1), state(bulleted, 1, 9)), bulleted)

		expect(up.paragraphs[0]?.pPr).toEqual({ bullet: DEFAULT_BULLET, marL: 342_900, indent: -342_900 })
		expect(up.paragraphs[1]?.pPr).toEqual({})

		const deep: TextBody = {
			bodyPr: {},
			paragraphs: [
				{ pPr: { lvl: 8, marL: 3_657_600, indent: -342_900 }, runs: [{ kind: "r", text: "Deep", rPr: {} }] },
				{ pPr: { lvl: 2, marL: 914_400 }, runs: [{ kind: "r", text: "Mid", rPr: {} }] }
			]
		}
		const down = body(run(changeLevel(1), state(deep, 1, 10)), deep)

		expect(down.paragraphs[0]?.pPr).toEqual({ lvl: 8, marL: 3_657_600, indent: -342_900 })
		expect(down.paragraphs[1]?.pPr).toEqual({ lvl: 3, marL: 1_371_600 })
	})

	it("Shift+Enter puts a line break with the caret's properties", () => {
		const broken = run(insertLineBreak, state(BODY, 6))

		expect(body(broken).paragraphs[0]?.runs).toEqual([
			{ kind: "r", text: "Hello", rPr: { lang: "en-GB" } },
			{ kind: "br", rPr: { lang: "en-GB" } },
			{ kind: "r", text: " world", rPr: { lang: "en-GB" } }
		])
	})

	it("links take http, https, mailto and slides; other schemes are refused", () => {
		const linked = run(setHyperlink({ kind: "url", href: "https://filen.io" }), state(BODY, 1, 6))

		expect(body(linked).paragraphs[0]?.runs[0]).toEqual({
			kind: "r",
			text: "Hello",
			rPr: { lang: "en-GB", hlinkClick: { kind: "url", href: "https://filen.io" } }
		})
		expect(setHyperlink({ kind: "url", href: "javascript:alert(1)" })(state(BODY, 1, 6))).toBe(false)
		expect(setHyperlink({ kind: "url", href: "file:///etc/passwd" })(state(BODY, 1, 6))).toBe(false)

		const removed = run(setHyperlink(undefined), linked.apply(linked.tr.setSelection(TextSelection.create(linked.doc, 1, 6))))

		expect(body(removed).paragraphs[0]?.runs[0]).toEqual({ kind: "r", text: "Hello world", rPr: { lang: "en-GB" } })
	})

	it("a caret in a link changes or removes the whole link, whatever its runs' formatting", () => {
		const url = (href: string) => ({ kind: "url" as const, href })
		const old = url("https://filen.io")
		const source: TextBody = {
			bodyPr: {},
			paragraphs: [
				{
					pPr: {},
					runs: [
						{ kind: "r", text: "See ", rPr: {} },
						{ kind: "r", text: "our ", rPr: { hlinkClick: old } },
						{ kind: "r", text: "new", rPr: { b: true, hlinkClick: { ...old } } },
						{ kind: "br", rPr: { hlinkClick: old } },
						{ kind: "r", text: " site", rPr: { hlinkClick: old } },
						{ kind: "r", text: "other", rPr: { hlinkClick: url("https://example.com") } }
					]
				}
			]
		}
		const links = (next: EditorState): unknown[] =>
			(body(next, source).paragraphs[0]?.runs ?? []).map(each => [
				each.kind === "r" ? each.text : each.kind,
				each.kind !== "opaque" && each.rPr.hlinkClick?.kind === "url" ? each.rPr.hlinkClick.href : undefined
			])
		const other = ["other", "https://example.com"]

		// Mid-word, between two words of the link, and at its end (after " site").
		for (const caret of [7, 9, 18]) {
			const start = state(source, caret)
			const changed = run(setHyperlink(url("https://filen.io/new")), start)

			expect(links(changed), String(caret)).toEqual([
				["See ", undefined],
				["our ", "https://filen.io/new"],
				["new", "https://filen.io/new"],
				["br", "https://filen.io/new"],
				[" site", "https://filen.io/new"],
				other
			])
			expect(changed.selection.from).toBe(caret)
			expect(links(run(setHyperlink(undefined), start)), String(caret)).toEqual([
				["See our ", undefined],
				["new", undefined],
				["br", undefined],
				[" site", undefined],
				other
			])
		}

		// At the link's start the caret has no link, as the dialog shows it, and touches no whole word.
		expect(setHyperlink(undefined)(state(source, 5))).toBe(false)
	})

	it("a link with a recoloured word is one link, and the word keeps its colour when the address changes", () => {
		const old = { kind: "url" as const, href: "https://filen.io" }
		const source: TextBody = {
			bodyPr: {},
			paragraphs: [
				{
					pPr: {},
					runs: [
						{ kind: "r", text: "Visit ", rPr: { hlinkClick: old } },
						{ kind: "r", text: "our", rPr: { hlinkClick: { ...old, color: "tx" } } },
						{ kind: "r", text: " website", rPr: { hlinkClick: old } }
					]
				}
			]
		}
		const address = { kind: "url" as const, href: "https://filen.io/new" }

		// In "Visit" and in the recoloured "our".
		for (const caret of [3, 8]) {
			const start = state(source, caret)

			expect(body(run(setHyperlink(undefined), start), source).paragraphs[0]?.runs, String(caret)).toEqual([
				{ kind: "r", text: "Visit our website", rPr: {} }
			])
			expect(body(run(setHyperlink(address), start), source).paragraphs[0]?.runs, String(caret)).toEqual([
				{ kind: "r", text: "Visit ", rPr: { hlinkClick: address } },
				{ kind: "r", text: "our", rPr: { hlinkClick: { ...address, color: "tx" } } },
				{ kind: "r", text: " website", rPr: { hlinkClick: address } }
			])
		}
	})

	it("a link only the caret's stored formatting holds is set on the word", () => {
		const start = state(BODY, 3)
		const stored = start.apply(
			start.tr.setStoredMarks([
				presentationTextSchema.marks["run"]!.create({ rPr: { hlinkClick: { kind: "url", href: "https://filen.io" } } })
			])
		)
		const linked = run(setHyperlink({ kind: "url", href: "https://example.com" }), stored)

		expect(body(linked).paragraphs[0]?.runs.map(each => (each.kind === "r" ? each.text : each.kind))).toEqual(["Hello", " world"])
	})

	it("a caret in no word and no link gets the address, or the slide's given text, as a link of its own", () => {
		const link = { kind: "url" as const, href: "https://filen.io" }
		const set = setHyperlink({ kind: "url", href: " https://filen.io " })

		// At a word's end, in the caret's formatting; what is typed next is no part of the link.
		const start = state(BODY, 6)
		const inserted = run(set, start)
		const typed = inserted.apply(inserted.tr.insertText("!"))

		expect(inserted.selection.from).toBe(6 + link.href.length)
		expect(body(typed).paragraphs[0]?.runs).toEqual([
			{ kind: "r", text: "Hello", rPr: { lang: "en-GB" } },
			{ kind: "r", text: link.href, rPr: { lang: "en-GB", hlinkClick: link } },
			{ kind: "r", text: "! world", rPr: { lang: "en-GB" } }
		])

		// In an empty paragraph, whose mark holds no link.
		const empty = state(BODY, 22)

		expect(empty.selection.$from.parent.content.size).toBe(0)
		expect(body(run(set, empty)).paragraphs[2]).toMatchObject({
			runs: [{ kind: "r", text: link.href, rPr: { sz: 2000, hlinkClick: link } }],
			endRPr: { sz: 2000 }
		})

		const slide = { kind: "slide" as const, slide: slideRef(257) }

		expect(body(run(setHyperlink(slide, undefined, "Slide 2"), empty)).paragraphs[2]?.runs).toEqual([
			{ kind: "r", text: "Slide 2", rPr: { sz: 2000, hlinkClick: slide } }
		])
		expect(setHyperlink(slide)(empty)).toBe(false)
		expect(setHyperlink({ kind: "url", href: "javascript:alert(1)" })(empty)).toBe(false)
		expect(setHyperlink(undefined)(empty)).toBe(false)
	})

	it("a link given to a selected shape without text puts no text in it", () => {
		const source: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [] }] }
		const linked = run(setHyperlink({ kind: "url", href: "https://filen.io" }), selectAllIn(state(source)))

		expect(body(linked, source).paragraphs[0]?.runs).toEqual([])
	})

	it("removes a link only the next typing would have", () => {
		const start = state(BODY, 6)
		const rPr = { lang: "en-GB", hlinkClick: { kind: "url" as const, href: "https://filen.io" } }
		const stored = start.apply(start.tr.setStoredMarks([RUN_MARK.create({ rPr })]))
		const removed = run(setHyperlink(undefined), stored)

		expect(selectionRunProps(stored, BOLD_TITLE).hlinkClick).toBeDefined()
		expect(selectionRunProps(removed, BOLD_TITLE).hlinkClick).toBeUndefined()
		expect(removed.doc.eq(start.doc)).toBe(true)
	})

	it("reads the selection's shown format where the runs agree", () => {
		expect(selectionRunProps(state(BODY, 1, 6), BOLD_TITLE)).toMatchObject({ b: true, sz: 4400, lang: "en-GB" })
		expect(selectionRunProps(state(BODY, 1, 20), BOLD_TITLE)).not.toHaveProperty("sz")
	})

	it("pasted HTML is sanitized, then read as paragraphs with the caret's format plus b/i/u/s", () => {
		const safe = safeClipboardHtml('<p style="color:red">One <b>two</b><script>alert(1)</script></p><div><i>three</i><br>four</div>')
		const parsed = new DOMParser().parseFromString(`<body>${safe}</body>`, "text/html")
		const slice = pastedSlice(parsed.body as unknown as PastedElement, { sz: 2000 }, null)
		const start = state(BODY, 6)
		const pasted = start.apply(start.tr.replaceSelection(slice))
		const result = body(pasted)

		expect(result.paragraphs[0]?.runs).toEqual([
			{ kind: "r", text: "Hello", rPr: { lang: "en-GB" } },
			{ kind: "r", text: "One ", rPr: { sz: 2000 } },
			{ kind: "r", text: "two", rPr: { sz: 2000, b: true } }
		])
		expect(result.paragraphs[1]?.runs).toEqual([
			{ kind: "r", text: "three", rPr: { sz: 2000, i: true } },
			{ kind: "br", rPr: { sz: 2000 } },
			{ kind: "r", text: "four", rPr: { sz: 2000 } },
			{ kind: "r", text: " world", rPr: { lang: "en-GB" } }
		])
		expect(JSON.stringify(result)).not.toContain("alert")
	})

	it("pastes the lines of white-space: pre-wrap content as paragraphs, and WebKit's converted spaces as spaces", () => {
		const safe = safeClipboardHtml(
			'<span style="white-space:pre-wrap">line one\nline  two\n\n</span><b>x<span class="Apple-converted-space">\u00a0</span></b>y'
		)
		const parsed = new DOMParser().parseFromString(`<body>${safe}</body>`, "text/html")
		const slice = pastedSlice(parsed.body as unknown as PastedElement, { sz: 2000 }, null)
		const lines: string[] = []

		slice.content.forEach(node => lines.push(node.textContent))
		expect(lines).toEqual(["line one", "line  two", "", "x y"])
	})
})
