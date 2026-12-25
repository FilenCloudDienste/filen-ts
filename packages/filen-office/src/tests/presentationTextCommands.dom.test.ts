// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { EditorState, TextSelection, type Transaction } from "prosemirror-state"
import {
	changeLevel,
	clearFormatting,
	horizontalMove,
	insertLineBreak,
	pastedSlice,
	pickBullet,
	plainTextSlice,
	selectAllIn,
	selectAllText,
	selectionRunProps,
	setBullet,
	setHyperlink,
	setRunProps,
	stepFontSize,
	steppedSize,
	tabKey,
	toggleBaseline,
	toggleRunFlag,
	toggleStrike,
	toggleUnderline,
	DEFAULT_BULLET,
	DEFAULT_NUMBERING,
	type PastedElement,
	type TextCommand,
	type TextDefaults
} from "../core/presentation/edit/commands/text"
import { slideRef, type Bullet, type ParaProps, type RunProps, type TextBody } from "../core/presentation/model"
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
		expect([200, 110, 105, 100, 96.5, 96].map(size => steppedSize(size, -1))).toEqual([190, 100, 100, 96, 96, 88])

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

	it("everything selected formats a body without text, and typing over it keeps the paragraph's and the run's format", () => {
		const field = { kind: "fld" as const, type: "slidenum", id: "{1}", text: "3", rPr: { sz: 1200 } }
		const empty: TextBody = { bodyPr: {}, paragraphs: [{ pPr: { algn: "ctr" }, runs: [], endRPr: { sz: 6000 } }] }
		const number: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [field] }] }

		for (const source of [empty, number])
			for (const start of [selectAllIn(state(source)), run(selectAllText, state(source))]) {
				expect(selectionRunProps(start, BOLD_TITLE)).toMatchObject({ b: true, sz: source === empty ? 6000 : 1200 })

				for (const command of [toggleRunFlag("b"), toggleUnderline(), toggleStrike(), toggleBaseline("super")])
					expect(run(command, start).doc.eq(start.doc)).toBe(false)
			}

		const title: TextBody = {
			bodyPr: {},
			paragraphs: [{ pPr: { algn: "ctr" }, runs: [{ kind: "r", text: "Title", rPr: { sz: 6000, b: true } }], endRPr: { sz: 6000 } }]
		}
		const all = run(selectAllText, state(title))

		expect(body(all.apply(all.tr.insertText("X")), title).paragraphs).toMatchObject([
			{ pPr: { algn: "ctr" }, runs: [{ kind: "r", text: "X", rPr: { sz: 6000, b: true } }], endRPr: { sz: 6000 } }
		])
	})

	it("a selected field shows its own format, so a second toggle turns it off", () => {
		const source = (before: RunProps): TextBody => ({
			bodyPr: {},
			paragraphs: [
				{
					pPr: {},
					runs: [
						{ kind: "r", text: "Page ", rPr: before },
						{ kind: "fld", type: "slidenum", id: "{1}", text: "3", rPr: {} },
						{ kind: "br", rPr: {} },
						{ kind: "r", text: "of 9", rPr: before }
					]
				}
			]
		})
		const start = state(source({}), 6, 7)
		const bold = run(toggleRunFlag("b"), start)

		expect(selectionRunProps(bold, BOLD_TITLE).b).toBe(true)
		expect(selectionRunProps(run(toggleRunFlag("b"), bold), BOLD_TITLE).b).toBe(false)

		// After bold text, a plain field turns bold at the first toggle.
		const after = state(source({ b: true }), 6, 7)

		expect(selectionRunProps(run(toggleRunFlag("b"), after), BOLD_TITLE).b).toBe(true)

		// A break's format is not seen: it does not make bold text mixed.
		const all = run(toggleRunFlag("b"), state(source({ b: true }), 1, 12))
		const plainBreak: TextBody = {
			bodyPr: {},
			paragraphs: [
				{
					pPr: {},
					runs: [
						{ kind: "r", text: "a", rPr: { b: true } },
						{ kind: "br", rPr: {} },
						{ kind: "r", text: "b", rPr: { b: true } }
					]
				}
			]
		}

		expect(selectionRunProps(all, BOLD_TITLE).b).toBe(true)
		expect(selectionRunProps(state(plainBreak, 1, 4), { paragraph: () => ({}) }).b).toBe(true)
	})

	it("clear formatting keeps links, except on what is typed next at a bare caret", () => {
		const link = { kind: "url" as const, href: "https://filen.io" }
		const over = { kind: "slide" as const, slide: slideRef(257) }
		const source: TextBody = {
			bodyPr: {},
			paragraphs: [
				{ pPr: {}, runs: [{ kind: "r", text: "site", rPr: { lang: "en-GB", b: true, hlinkClick: link, hlinkMouseOver: over } }] }
			]
		}
		const kept = [{ kind: "r", text: "site", rPr: { lang: "en-GB", hlinkClick: link, hlinkMouseOver: over } }]

		// A selection, and a caret in the word.
		expect(body(run(clearFormatting(), state(source, 1, 5)), source).paragraphs[0]?.runs).toEqual(kept)
		expect(body(run(clearFormatting(), state(source, 3)), source).paragraphs[0]?.runs).toEqual(kept)

		const end = run(clearFormatting(), state(source, 5))

		expect(body(end.apply(end.tr.insertText("!")), source).paragraphs[0]?.runs[1]).toEqual({
			kind: "r",
			text: "!",
			rPr: { lang: "en-GB" }
		})
	})

	it("a picked bullet replaces the shown one with its indent kept, and a numbering picked again keeps its start", () => {
		const one = (pPr: ParaProps): TextBody => ({ bodyPr: {}, paragraphs: [{ pPr, runs: [{ kind: "r", text: "Item", rPr: {} }] }] })
		const square: Bullet = { kind: "char", char: "▪" }
		const indent = { marL: 457_200, indent: -457_200 }
		const pick = (bullet: Bullet, pPr: ParaProps, defaults?: TextDefaults): ParaProps | undefined => {
			const source = one(pPr)

			return body(run(pickBullet(bullet, defaults, "Arial"), state(source, 2)), source).paragraphs[0]?.pPr
		}

		expect(pick(square, { bullet: DEFAULT_BULLET, ...indent })).toEqual({ bullet: square, buFont: { typeface: "Arial" }, ...indent })
		expect(pick(square, { bullet: square, ...indent })).toMatchObject({ bullet: square })
		// An inherited bullet: its indent stays inherited.
		expect(pick(square, {}, { paragraph: () => ({ bullet: DEFAULT_BULLET, ...indent }) })).toEqual({
			bullet: square,
			buFont: { typeface: "Arial" }
		})

		const from3: Bullet = { kind: "autoNum", scheme: "arabicPeriod", startAt: 3 }

		expect(pick(DEFAULT_NUMBERING, { bullet: from3, ...indent })?.bullet).toEqual(from3)
		expect(pick({ kind: "autoNum", scheme: "romanUcPeriod" }, { bullet: from3, ...indent })?.bullet).toEqual({
			kind: "autoNum",
			scheme: "romanUcPeriod"
		})
	})

	it("the bullet and numbering toggles turn off any bullet and any numbering", () => {
		const toggled = (bullets: readonly Bullet[], bullet: Bullet): (Bullet | undefined)[] => {
			const source: TextBody = {
				bodyPr: {},
				paragraphs: bullets.map(each => ({ pPr: { bullet: each }, runs: [{ kind: "r", text: "Item", rPr: {} }] }))
			}

			return body(run(setBullet(bullet), selectAllIn(state(source))), source).paragraphs.map(each => each.pPr.bullet)
		}
		const none: Bullet = { kind: "none" }
		const roman: Bullet = { kind: "autoNum", scheme: "romanUcPeriod" }

		expect(toggled([roman], DEFAULT_NUMBERING)).toEqual([none])
		expect(
			toggled(
				[
					{ kind: "blip", part: "/ppt/media/image1.png" },
					{ kind: "char", char: "▪" }
				],
				DEFAULT_BULLET
			)
		).toEqual([none, none])
		expect(toggled([roman, none], DEFAULT_NUMBERING)).toEqual([DEFAULT_NUMBERING, DEFAULT_NUMBERING])
		expect(toggled([roman], DEFAULT_BULLET)).toEqual([DEFAULT_BULLET])
	})

	it("pasted lines take the paragraph they go into, the last one that of the text it runs into", () => {
		const listed: ParaProps = { lvl: 2, algn: "ctr", bullet: DEFAULT_BULLET }
		const right: ParaProps = { algn: "r", rtl: true }
		const source: TextBody = {
			bodyPr: {},
			paragraphs: [
				{ pPr: listed, runs: [{ kind: "r", text: "Hello world", rPr: {} }], endRPr: { sz: 2000 } },
				{ pPr: right, runs: [{ kind: "r", text: "Second", rPr: {} }], endRPr: { sz: 3000 } }
			]
		}
		const paste = (text: string, start: EditorState) => {
			const next = start.apply(start.tr.replaceSelection(plainTextSlice(text, {}, start.selection)))

			return body(next, source).paragraphs.map(each => [
				each.runs.map(item => (item.kind === "r" ? item.text : "")).join(""),
				each.pPr,
				each.endRPr
			])
		}
		const second = ["Second", right, { sz: 3000 }]

		for (const [caret, text, lines] of [
			[6, "a\nb\nc", ["Helloa", "b", "c world"]],
			[1, "a\n", ["a", "Hello world"]],
			[12, "\na\nb", ["Hello world", "a", "b"]]
		] as const)
			expect(paste(text, state(source, caret)), text).toEqual([...lines.map(line => [line, listed, { sz: 2000 }]), second])

		// Across two paragraphs, with text after the selection, then with none.
		expect(paste("a\nb\nc", state(source, 6, 17))).toEqual([
			["Helloa", listed, { sz: 2000 }],
			["b", listed, { sz: 2000 }],
			["cond", right, { sz: 3000 }]
		])

		const all = run(selectAllText, state(source))

		expect(paste("a\nb", all)).toEqual([
			["a", listed, { sz: 2000 }],
			["b", listed, { sz: 2000 }]
		])

		const html = new DOMParser().parseFromString("<body><p>a</p><p>b</p></body>", "text/html")
		const start = state(source, 6)
		const pasted = start.apply(start.tr.replaceSelection(pastedSlice(html.body as unknown as PastedElement, {}, start.selection)))

		expect(body(pasted, source).paragraphs.map(each => each.pPr)).toEqual([listed, listed, right])
	})
})
