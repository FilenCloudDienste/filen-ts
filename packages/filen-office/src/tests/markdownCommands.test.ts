import { describe, expect, it } from "vitest"
import { EditorSelection, EditorState, type StateCommand, type Transaction } from "@codemirror/state"
import { insertLink, toggleInlineMarker, toggleItalic } from "../core/markdown/index"

// Runs a command on `doc` with `[from, to]` selected; returns the new document and selection.
function run(command: StateCommand, doc: string, from: number, to = from, readOnly = false) {
	let state = EditorState.create({ doc, selection: EditorSelection.single(from, to), extensions: EditorState.readOnly.of(readOnly) })
	const handled = command({
		state,
		dispatch: (transaction: Transaction) => {
			state = transaction.state
		}
	})
	const range = state.selection.main

	return { handled, doc: state.doc.toString(), selected: state.sliceDoc(range.from, range.to), cursor: range.head }
}

// Runs a command with the whole of `doc` selected.
function all(command: StateCommand, doc: string) {
	return run(command, doc, 0, doc.length)
}

// Toggles twice with the selection the first toggle leaves, and expects the original text back.
function undoes(command: StateCommand, doc: string, from = 0, to = doc.length) {
	let state = EditorState.create({ doc, selection: EditorSelection.single(from, to) })

	for (const changed of [true, false]) {
		command({
			state,
			dispatch: (transaction: Transaction) => {
				state = transaction.state
			}
		})

		expect(state.doc.toString() !== doc).toBe(changed)
	}
}

const bold = toggleInlineMarker("**")
const strike = toggleInlineMarker("~~")

describe("toggleInlineMarker", () => {
	it("wraps the selection and keeps it selected", () => {
		expect(run(bold, "a word here", 2, 6)).toMatchObject({ doc: "a **word** here", selected: "word" })
	})

	it("unwraps a selection with the markers just outside it", () => {
		expect(run(bold, "a **word** here", 4, 8)).toMatchObject({ doc: "a word here", selected: "word" })
	})

	it("unwraps a selection that includes the markers", () => {
		expect(run(bold, "a **word** here", 2, 10)).toMatchObject({ doc: "a word here", selected: "word" })
	})

	it("inserts an empty pair with the cursor inside, and takes it out again", () => {
		const inserted = run(bold, "ab", 1)

		expect(inserted).toMatchObject({ doc: "a****b", cursor: 3 })
		expect(run(bold, inserted.doc, inserted.cursor)).toMatchObject({ doc: "ab", cursor: 1 })
	})

	it("does nothing in a read-only editor", () => {
		expect(run(bold, "word", 0, 4, true)).toMatchObject({ handled: false, doc: "word" })
	})

	it("wraps a triple-clicked line without its line break, and toggles it back off", () => {
		const wrapped = run(bold, "line\nnext", 0, 5)

		expect(wrapped).toMatchObject({ doc: "**line**\nnext", selected: "**line**\n" })
		expect(run(bold, wrapped.doc, 0, wrapped.selected.length)).toMatchObject({ doc: "line\nnext", selected: "line\n" })
	})

	it("keeps surrounding whitespace outside the markers", () => {
		const wrapped = run(bold, "a word here", 2, 7)

		expect(wrapped).toMatchObject({ doc: "a **word** here", selected: "**word** " })
		expect(run(bold, wrapped.doc, 2, 11)).toMatchObject({ doc: "a word here", selected: "word " })
		expect(run(toggleInlineMarker("~~"), "  word  ", 0, 8)).toMatchObject({ doc: "  ~~word~~  " })
	})

	it("wraps each line of a multi-paragraph selection", () => {
		const wrapped = run(bold, "p1\n\np2", 0, 6)

		expect(wrapped).toMatchObject({ doc: "**p1**\n\n**p2**", selected: "**p1**\n\n**p2**" })
		expect(run(bold, wrapped.doc, 0, wrapped.doc.length)).toMatchObject({ doc: "p1\n\np2", selected: "p1\n\np2" })
	})

	it("wraps only the unwrapped lines of a partly formatted selection", () => {
		expect(run(bold, "**a**\nb", 0, 7)).toMatchObject({ doc: "**a**\n**b**" })
	})

	it("inserts an empty pair at the cursor for an all-whitespace selection", () => {
		expect(run(bold, "a  b", 1, 3)).toMatchObject({ doc: "a  ****b", cursor: 5 })
	})

	it("reads separate pairs at both ends as one partly formatted selection and merges them", () => {
		expect(all(bold, "**a** and **b**")).toMatchObject({ doc: "**a and b**", selected: "a and b" })
		expect(all(bold, "**Name:** x, **Age**").doc).toBe("**Name: x, Age**")
		expect(all(strike, "~~a~~ and ~~b~~")).toMatchObject({ doc: "~~a and b~~", selected: "a and b" })
		expect(all(bold, "***a*** and ***b***").doc).toBe("***a* and *b***")
		expect(run(bold, "**a** and **b**", 2, 13)).toMatchObject({ doc: "**a and b**", selected: "a and b" })
	})

	it("turns off what it merged, with the markers inside or outside the selection", () => {
		const wrapped = run(bold, "**a** and **b**\nnext", 0, 16)

		expect(wrapped).toMatchObject({ doc: "**a and b**\nnext", selected: "**a and b**\n" })
		expect(run(bold, wrapped.doc, 0, wrapped.selected.length).doc).toBe("a and b\nnext")
		expect(run(bold, "**a and b**", 2, 9).doc).toBe("a and b")
	})

	it("still unwraps nested pairs one at a time", () => {
		expect(all(bold, "**a **b** c**").doc).toBe("a **b** c")
		expect(all(bold, "****a** and **b****").doc).toBe("**a** and **b**")
		expect(all(bold, "***a***").doc).toBe("*a*")
		expect(all(bold, "****").doc).toBe("")
	})

	it("takes in formatted parts of the selection instead of stacking markers", () => {
		expect(all(bold, "**x** y").doc).toBe("**x y**")
		expect(all(strike, "~~x~~ y").doc).toBe("~~x y~~")
		expect(all(strike, "~x~ y").doc).toBe("~~x y~~")
	})

	it("keeps an inner pair whose removal would break the formatting next to it", () => {
		expect(all(toggleItalic, "**Name:**_value_").doc).toBe("_**Name:**_value__")
		expect(all(bold, "x **b**_u_").doc).toBe("**x **b**_u_**")
		expect(all(strike, "_u_~~s~~ x").doc).toBe("~~_u_~~s~~ x~~")
		expect(all(strike, "_u_~~s~~").doc).toBe("_u_~~s~~")
		expect(run(toggleItalic, "**Name:**_value_ x", 9, 18).doc).toBe("**Name:**_value x_")
		expect(all(toggleItalic, "**_a_**: b").doc).toBe("_**a**: b_")
		expect(all(toggleItalic, "**a**_b_").doc).toBe("_**a**b_")
		undoes(toggleItalic, "**Name:**_value_")
		undoes(bold, "x **b**_u_")
		undoes(strike, "_u_~~s~~ x")
	})

	it("ignores escaped markers and code spans when it pairs markers", () => {
		expect(all(bold, "**a \\*\\* b**").doc).toBe("a \\*\\* b")
		expect(all(bold, "**a `x** y **z` b**").doc).toBe("a `x** y **z` b")
		expect(all(bold, "`a**b**` c").doc).toBe("**`a**b**` c**")
	})

	it("never puts a strikethrough marker next to another tilde", () => {
		expect(all(strike, "~x~").doc).toBe("x")
		expect(all(strike, "~5 min").doc).toBe("~5 min")
		expect(all(strike, "~~~x~~~").doc).toBe("~~~x~~~")
		expect(run(strike, "~~a b~~", 2, 3).doc).toBe("~~a b~~")
		expect(run(strike, "~~a~~", 0).doc).toBe("~~a~~")
	})

	it("takes a strikethrough off again next to lines that cannot have one", () => {
		expect(all(strike, "- foo\n- ~5 min").doc).toBe("- ~~foo~~\n- ~5 min")

		for (const doc of ["- foo\n- ~5 min", "foo\n~/bin", "foo\nbar~\nbaz", "~~~\nfoo\n~~~", "~~~~\nfoo\n~~~~"]) {
			undoes(strike, doc)
		}
	})

	it("undoes itself around a literal marker", () => {
		for (const doc of ["x = 2**3", "price** incl. VAT", "Total* excl.", "pass **kwargs to it", "src/**/*.ts", "2**3 *a *b"]) {
			undoes(bold, doc)
			undoes(bold, `${doc}\n`)
		}

		undoes(bold, "foo **bar baz** qux", 4, 9)
		undoes(strike, "a~~b")
	})

	it("undoes itself when the selection cuts through a pair", () => {
		undoes(bold, "*read this*", 6, 11)
		undoes(bold, "*Note: read*", 0, 5)
		undoes(bold, "**aa** b **cc**", 3, 12)
		undoes(strike, "~~aa~~ b ~~cc~~", 3, 12)
	})

	it("undoes itself when the selection stops before a marker of more than the selected text", () => {
		// On, then off again.
		const twice = (command: StateCommand, doc: string, from: number, to: number, on: string, off: string): void => {
			const first = run(command, doc, from, to)
			const start = first.doc.indexOf(first.selected)

			expect(first.doc).toBe(on)
			expect(run(command, first.doc, start, start + first.selected.length).doc).toBe(off)
		}

		expect(run(bold, "- **two**", 0, 7)).toMatchObject({ doc: "- **two**", selected: "- **two**" })
		twice(bold, "- **two**", 0, 7, "- **two**", "- two")
		twice(bold, "one\n**two**", 0, 9, "**one**\n**two**", "one\ntwo")
		twice(bold, "**ab** cd\nfoo", 2, 13, "**ab cd**\n**foo**", "ab cd\nfoo")
		twice(strike, "one\n~~two~~", 0, 9, "~~one~~\n~~two~~", "one\ntwo")
	})

	it("leaves the characters of links and URLs alone", () => {
		expect(all(toggleItalic, "[t](http://h/_n_/x) bc").doc).toBe("_[t](http://h/_n_/x) bc_")
		expect(all(toggleItalic, '[t](a_b_ "_c_") _d_').doc).toBe('_[t](a_b_ "_c_") d_')
		expect(all(toggleItalic, "<http://h/_n_/x> _a_").doc).toBe("_<http://h/_n_/x> a_")
		expect(all(toggleItalic, "see http://h/_n_/x").doc).toBe("_see http://h/_n_/x_")
		expect(all(bold, "**https://h/x** b").doc).toBe("**https://h/x b**")
		expect(all(bold, "**https://h/x**").doc).toBe("https://h/x")
	})

	it("takes bold off through italic markers in between", () => {
		expect(run(bold, "**_word_**", 3, 7)).toMatchObject({ doc: "_word_", selected: "word" })
		expect(all(bold, "_**word**_").doc).toBe("_word_")
	})
})

describe("block prefixes", () => {
	const code = toggleInlineMarker("`")

	// Toggles the whole document on, compares, and toggles it off again.
	function toggles(command: StateCommand, doc: string, wrapped: string): void {
		const on = all(command, doc)

		expect(on.doc).toBe(wrapped)
		expect(all(command, on.doc).doc).toBe(doc)
	}

	it("keeps list, heading, quote and task markers in front of the formatting", () => {
		toggles(bold, "- one\n- two", "- **one**\n- **two**")
		toggles(bold, "* a\n+ b", "* **a**\n+ **b**")
		toggles(bold, "1. a\n  2) b", "1. **a**\n  2) **b**")
		toggles(bold, "# Title", "# **Title**")
		toggles(bold, "> q\n>r", "> **q**\n>**r**")
		toggles(bold, "- [ ] t\n- [X] u", "- [ ] **t**\n- [X] **u**")
		toggles(bold, "> - [x] t", "> - [x] **t**")
		toggles(toggleItalic, "- one\n- two", "- _one_\n- _two_")
		toggles(strike, "- one\n- two", "- ~~one~~\n- ~~two~~")
	})

	it("keeps the closing sequence of a heading behind the formatting", () => {
		toggles(bold, "## Title ##", "## **Title** ##")
		toggles(code, "- # T #  \ntext", "- # `T` #  \n`text`")
		toggles(bold, "# C#", "# **C#**")
		toggles(bold, "a ##", "**a ##**")
		expect(run(bold, "## Title ##", 9, 11).doc).toBe("## Title **##**")
		expect(all(insertLink, "## Title ##").doc).toBe("## [Title](url) ##")
	})

	it("starts at the content when the selection starts inside the prefix", () => {
		expect(run(bold, "- [ ] t", 2, 7).doc).toBe("- [ ] **t**")
		expect(run(bold, "  - t", 2, 5).doc).toBe("  - **t**")
	})

	it("treats a line holding only markers as blank", () => {
		toggles(bold, "- a\n- \n-\n#\n> \n- [ ]\n* * *\n- b", "- **a**\n- \n-\n#\n> \n- [ ]\n* * *\n- **b**")
	})

	it("puts an empty pair after the block marker of a selection without text", () => {
		expect(run(bold, "- \n- two", 0, 3)).toMatchObject({ doc: "- ****\n- two", cursor: 4 })
		expect(run(bold, "- ", 2, 0)).toMatchObject({ doc: "- ****", cursor: 4 })
		expect(run(bold, "#\ntext", 0, 2)).toMatchObject({ doc: "# ****\ntext", cursor: 4 })
		expect(run(bold, "* * *", 0, 5)).toMatchObject({ doc: "* * * ****", cursor: 8 })
		expect(run(bold, "- a\n- ", 3, 6)).toMatchObject({ doc: "- a\n- ****", cursor: 8 })
		expect(run(insertLink, "-\n- two", 0, 2)).toMatchObject({ doc: "- [](url)\n- two", cursor: 3 })
	})

	it("only reads a prefix at the start of a line and with its space", () => {
		expect(run(bold, "a - b", 2, 5).doc).toBe("a **- b**")
		expect(all(bold, "-b").doc).toBe("**-b**")
		expect(all(bold, "#tag").doc).toBe("**#tag**")
		expect(all(bold, "- [x](url)").doc).toBe("- **[x](url)**")
		expect(all(bold, "*word*").doc).toBe("***word***")
	})

	it("ends a code span at every block marker and after a heading", () => {
		toggles(code, "- one\n- two", "- `one`\n- `two`")
		toggles(code, "> a\n> b", "> `a`\n> `b`")
		toggles(code, "# T\ntext\nmore", "# `T`\n`text\nmore`")
		toggles(code, "- one\n  more\n- two", "- `one\n  more`\n- `two`")
	})
})

describe("inline code", () => {
	const code = toggleInlineMarker("`")

	it("wraps and unwraps a plain selection with one backtick", () => {
		const wrapped = run(code, "a word here", 2, 6)

		expect(wrapped).toMatchObject({ doc: "a `word` here", selected: "word" })
		expect(run(code, wrapped.doc, 3, 7)).toMatchObject({ doc: "a word here", selected: "word" })
	})

	it("uses a longer fence around content with a backtick, and toggles back", () => {
		const wrapped = run(code, "a`b", 0, 3)

		expect(wrapped).toMatchObject({ doc: "``a`b``", selected: "a`b" })
		expect(run(code, wrapped.doc, 2, 5)).toMatchObject({ doc: "a`b", selected: "a`b" })
		expect(run(code, wrapped.doc, 0, 7)).toMatchObject({ doc: "a`b", selected: "a`b" })
	})

	it("pads content that starts or ends with a backtick, and toggles back", () => {
		const wrapped = run(code, "`x", 0, 2)

		expect(wrapped).toMatchObject({ doc: "`` `x ``", selected: "`x" })
		expect(run(code, wrapped.doc, 3, 5)).toMatchObject({ doc: "`x", selected: "`x" })
		expect(run(code, wrapped.doc, 0, 8)).toMatchObject({ doc: "`x", selected: "`x" })
	})

	it("does not read two code spans as one", () => {
		expect(run(code, "`a` and `b`", 0, 11)).toMatchObject({ doc: "`` `a` and `b` ``" })
	})

	it("keeps a soft line break inside one span but splits at blank lines", () => {
		expect(run(code, "a\nb\n\nc", 0, 6)).toMatchObject({ doc: "`a\nb`\n\n`c`" })
	})

	it("inserts an empty pair at the cursor, and takes it out again", () => {
		const inserted = run(code, "ab", 1)

		expect(inserted).toMatchObject({ doc: "a``b", cursor: 2 })
		expect(run(code, inserted.doc, inserted.cursor)).toMatchObject({ doc: "ab", cursor: 1 })
	})
})

describe("toggleItalic", () => {
	it("uses _ between word boundaries", () => {
		expect(run(toggleItalic, "a word here", 2, 6)).toMatchObject({ doc: "a _word_ here", selected: "word" })
	})

	it("uses * mid-word, where _ would not render", () => {
		expect(run(toggleItalic, "unbelievable", 2, 8)).toMatchObject({ doc: "un*believ*able", selected: "believ" })
		expect(run(toggleItalic, "word here", 0, 2)).toMatchObject({ doc: "*wo*rd here" })
		expect(run(toggleItalic, "ab", 1)).toMatchObject({ doc: "a**b", cursor: 2 })
	})

	it("takes either marker off", () => {
		expect(run(toggleItalic, "a _word_ here", 3, 7)).toMatchObject({ doc: "a word here", selected: "word" })
		expect(run(toggleItalic, "un*believ*able", 3, 9)).toMatchObject({ doc: "unbelievable", selected: "believ" })
		expect(run(toggleItalic, "a *word* here", 2, 8)).toMatchObject({ doc: "a word here", selected: "word" })
	})

	it("never reads half of a bold pair as italic", () => {
		expect(run(toggleItalic, "a **word** here", 4, 8)).toMatchObject({ doc: "a **_word_** here", selected: "word" })
		expect(run(toggleItalic, "a **word** here", 2, 10)).toMatchObject({ doc: "a _**word**_ here", selected: "**word**" })
		expect(run(toggleItalic, "__word__", 2, 6)).toMatchObject({ doc: "__*word*__", selected: "word" })
		expect(all(toggleItalic, "__word__")).toMatchObject({ doc: "___word___", selected: "__word__" })
		expect(run(toggleItalic, "****", 2).doc).toBe("**__**")
		expect(run(toggleItalic, "**", 1).doc).toBe("")
	})

	it("takes italic off bold italic text", () => {
		expect(run(toggleItalic, "***word***", 3, 7)).toMatchObject({ doc: "**word**", selected: "word" })
		expect(all(toggleItalic, "***word***").doc).toBe("**word**")
		expect(all(toggleItalic, "___word___").doc).toBe("__word__")
		expect(run(toggleItalic, "un***believ***able", 5, 11).doc).toBe("un**believ**able")
		expect(run(toggleItalic, "***word***", 2, 8).doc).toBe("**word**")
		expect(all(toggleItalic, "***bold** it*").doc).toBe("**bold** it")
		expect(run(toggleItalic, "_**word**_", 3, 7)).toMatchObject({ doc: "**word**", selected: "word" })
		expect(all(toggleItalic, "**_word_**").doc).toBe("**word**")
	})

	it("does not read separate pairs, or part of a bold pair, as one italic pair", () => {
		expect(all(toggleItalic, "_a_ and _b_")).toMatchObject({ doc: "_a and b_", selected: "a and b" })
		expect(all(toggleItalic, "*a* and *b*").doc).toBe("_*a* and *b*_")
		expect(all(toggleItalic, "**a** and *b*").doc).toBe("_**a** and *b*_")
		expect(all(toggleItalic, "*a* and **b**").doc).toBe("_*a* and **b**_")
		expect(all(toggleItalic, "**bold *it***").doc).toBe("_**bold *it***_")
	})

	it("unwraps around nested bold and intraword underscores", () => {
		expect(all(toggleItalic, "*a **b** c*").doc).toBe("a **b** c")
		expect(all(toggleItalic, "_snake_case_").doc).toBe("snake_case")
	})

	it("undoes itself around a literal marker and when the selection cuts through a pair", () => {
		undoes(toggleItalic, "a_ and b")
		undoes(toggleItalic, "2*3")
		undoes(toggleItalic, "__read this__", 7, 13)
		undoes(toggleItalic, "**ab**", 3, 6)
		undoes(toggleItalic, "a **bc d ef**", 5, 13)
	})

	it("does nothing in a read-only editor", () => {
		expect(run(toggleItalic, "word", 0, 4, true)).toMatchObject({ handled: false, doc: "word" })
	})

	it("trims whitespace and line breaks, choosing the marker from each line's trimmed bounds", () => {
		const wrapped = run(toggleItalic, "a word\nnext", 2, 7)

		expect(wrapped).toMatchObject({ doc: "a _word_\nnext", selected: "_word_\n" })
		expect(run(toggleItalic, wrapped.doc, 2, 9)).toMatchObject({ doc: "a word\nnext", selected: "word\n" })
		expect(run(toggleItalic, "x one\ntwo", 2, 9)).toMatchObject({ doc: "x _one_\n_two_" })
	})
})

describe("insertLink", () => {
	it("makes the selection the label and selects the url placeholder", () => {
		expect(run(insertLink, "see docs now", 4, 8)).toMatchObject({ doc: "see [docs](url) now", selected: "url" })
	})

	it("makes a selected url the target, with the cursor in the empty label", () => {
		expect(run(insertLink, "https://filen.io", 0, 16)).toMatchObject({ doc: "[](https://filen.io)", cursor: 1 })
	})

	it("inserts an empty link with nothing selected", () => {
		expect(run(insertLink, "", 0)).toMatchObject({ doc: "[](url)", cursor: 1 })
	})

	it("keeps whitespace and line breaks at the edges of the selection outside the link", () => {
		expect(run(insertLink, "docs\nnext", 0, 5)).toMatchObject({ doc: "[docs](url)\nnext", selected: "url" })
		expect(run(insertLink, "https://filen.io\nnext", 0, 17)).toMatchObject({ doc: "[](https://filen.io)\nnext", cursor: 1 })
		expect(run(insertLink, "a word here", 1, 7)).toMatchObject({ doc: "a [word](url) here", selected: "url" })
		expect(run(insertLink, "a\nb\n", 0, 4)).toMatchObject({ doc: "[a\nb](url)\n", selected: "url" })
	})

	it("inserts an empty link before an all-whitespace selection", () => {
		expect(run(insertLink, "a\n\nb", 2, 3)).toMatchObject({ doc: "a\n[](url)\nb", cursor: 3 })
		expect(run(insertLink, "a  b", 1, 3)).toMatchObject({ doc: "a[](url)  b", cursor: 2 })
	})

	it("keeps the block prefix of a selected line in front of the link", () => {
		expect(run(insertLink, "# Title\nnext", 0, 8)).toMatchObject({ doc: "# [Title](url)\nnext", selected: "url" })
		expect(run(insertLink, "- https://filen.io", 0, 18)).toMatchObject({ doc: "- [](https://filen.io)", cursor: 3 })
		expect(run(insertLink, "- ", 0, 2)).toMatchObject({ doc: "- [](url)", cursor: 3 })
		expect(run(insertLink, "a\n- foo", 1, 7)).toMatchObject({ doc: "a\n- [foo](url)", selected: "url" })
	})
})
