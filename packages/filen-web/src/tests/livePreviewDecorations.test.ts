import { describe, expect, it, vi } from "vitest"
import { EditorSelection, EditorState } from "@codemirror/state"
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language"
import { history, undo, undoDepth } from "@codemirror/commands"
import type { Decoration } from "@codemirror/view"
import { codeLanguageSupport } from "@filen/office/dom/code"
import { buildLivePreview, type LivePreviewConfig } from "@/features/preview/lib/livePreview/decorations"
import { BULLET, CheckboxWidget, EmbedWidget, FenceLabelWidget, ImageWidget, TableWidget } from "@/features/preview/lib/livePreview/widgets"
import { linkAt, toggleTask } from "@/features/preview/lib/livePreview/commands"
import { previewImageSource } from "@/features/preview/components/markdownViewer.logic"

// The live preview's decorations, read from the markdown syntax tree: each element styled in place, its syntax hidden
// (or drawn as a widget) except where the selection touches it, and only within the stretch asked for.

const renderMath = (): (() => void) => () => undefined
const renderMermaid = (): (() => void) => () => undefined

const CONFIG: LivePreviewConfig = {
	image: previewImageSource,
	openLink: () => undefined,
	labels: { imageNotLoaded: alt => `not loaded: ${alt}`, task: "Toggle task", openLink: "Ctrl+click to open" },
	math: renderMath,
	mermaid: renderMermaid
}

const MARKDOWN = codeLanguageSupport("markdown")

function stateOf(doc: string, cursor?: number): EditorState {
	const state = EditorState.create({
		doc,
		extensions: [MARKDOWN, history()],
		...(cursor === undefined ? {} : { selection: EditorSelection.cursor(cursor) })
	})

	ensureSyntaxTree(state, state.doc.length, 5000)

	// A transaction picks up the tree the parse reached.
	return state.update({}).state
}

// What a test reads of a decoration's spec (CodeMirror types it any).
interface Spec {
	readonly widget?: unknown
	readonly class?: unknown
	readonly attributes?: unknown
}

function specOf(decoration: Decoration): Spec {
	return decoration.spec as Spec
}

interface Found {
	readonly from: number
	readonly to: number
	readonly spec: Spec
}

function decorate(doc: string, options?: { cursor?: number; from?: number; to?: number; config?: LivePreviewConfig }) {
	const state = stateOf(doc, options?.cursor)
	const built = buildLivePreview(
		state,
		options?.from ?? 0,
		options?.to ?? state.doc.length,
		options?.cursor !== undefined,
		options?.config ?? CONFIG
	)
	const found: Found[] = []

	built.decorations.between(0, state.doc.length, (from, to, decoration) => {
		found.push({ from, to, spec: specOf(decoration) })
	})

	return { state, found, blocks: built.blocks }
}

function hidden(found: readonly Found[]): [number, number][] {
	return found
		.filter(({ spec, from, to }) => to > from && spec.widget === undefined && spec.class === undefined)
		.filter(({ spec }) => spec.attributes === undefined)
		.map(({ from, to }) => [from, to])
}

function classesAt(found: readonly Found[], pos: number): string[] {
	return found
		.filter(({ from, to, spec }) => from === pos && to === pos && typeof spec.class === "string")
		.map(({ spec }) => String(spec.class))
}

function marks(found: readonly Found[], className: string): [number, number][] {
	return found.filter(({ from, to, spec }) => to > from && spec.class === className).map(({ from, to }) => [from, to])
}

function widgets<T>(found: readonly Found[], type: abstract new (...args: never[]) => T): { from: number; to: number; widget: T }[] {
	return found.flatMap(({ from, to, spec }) => {
		const widget = spec.widget

		return widget instanceof type ? [{ from, to, widget }] : []
	})
}

describe("live preview decorations", () => {
	it("sizes a heading and hides its marks until the cursor is on its line", () => {
		const doc = "# Title\n\ntext"

		expect(classesAt(decorate(doc).found, 0)).toEqual(["cm-lp-heading cm-lp-h1"])
		expect(hidden(decorate(doc).found)).toEqual([[0, 2]])
		expect(hidden(decorate(doc, { cursor: 4 }).found)).toEqual([])
		// Elsewhere in the document: hidden again.
		expect(hidden(decorate(doc, { cursor: doc.length }).found)).toEqual([[0, 2]])
	})

	it("styles bold, italic, strikethrough and inline code, showing their marks only where the cursor touches", () => {
		const doc = "a **b** _c_ ~~d~~ `e`"
		const { found } = decorate(doc)

		expect(marks(found, "cm-lp-strong")).toEqual([[2, 7]])
		expect(marks(found, "cm-lp-em")).toEqual([[8, 11]])
		expect(marks(found, "cm-lp-strike")).toEqual([[12, 17]])
		expect(marks(found, "cm-lp-code")).toEqual([[19, 20]])
		expect(hidden(found)).toEqual([
			[2, 4],
			[5, 7],
			[8, 9],
			[10, 11],
			[12, 14],
			[15, 17],
			[18, 19],
			[20, 21]
		])
		// In the bold span: its marks show, the others stay hidden.
		expect(hidden(decorate(doc, { cursor: 4 }).found)).toEqual([
			[8, 9],
			[10, 11],
			[12, 14],
			[15, 17],
			[18, 19],
			[20, 21]
		])
	})

	it("draws a link as its text and finds its URL", () => {
		const doc = "see [docs](https://filen.io/docs) and <https://a.example> or https://b.example"
		const { found, state } = decorate(doc)

		expect(marks(found, "cm-lp-link")).toContainEqual([5, 9])
		expect(hidden(found)).toContainEqual([4, 5])
		expect(hidden(found)).toContainEqual([9, 33])
		expect(linkAt(state, 6)).toBe("https://filen.io/docs")
		expect(linkAt(state, doc.indexOf("a.example"))).toBe("https://a.example")
		expect(linkAt(state, doc.indexOf("b.example"))).toBe("https://b.example")
		expect(linkAt(state, 1)).toBeNull()
		expect(hidden(decorate(doc, { cursor: 6 }).found)).not.toContainEqual([9, 33])
	})

	it("resolves a reference link through its definition", () => {
		const state = stateOf("[docs][ref]\n\n[ref]: https://filen.io")

		expect(linkAt(state, 2)).toBe("https://filen.io")
	})

	it("keeps brackets nothing defines as prose", () => {
		const doc = "See [TODO] and arr[0], [a][nope], [**b**] and ![logo].\n\n> [!NOTE]"
		const { found, state } = decorate(doc)

		expect(marks(found, "cm-lp-link")).toEqual([])
		expect(widgets(found, ImageWidget)).toEqual([])
		// Only the bold marks and the quote's, never a bracket.
		expect(hidden(found).map(([from, to]) => doc.slice(from, to))).toEqual(["**", "**", "> "])
		expect(linkAt(state, doc.indexOf("TODO"))).toBeNull()
	})

	it("draws the full, collapsed and shortcut forms of a defined reference, wherever it is defined", () => {
		const doc =
			"[a][ref] [ref][] [REF] [nested] [e]()\n\n[ref]: <https://one.example>\n[ref]: https://two.example\n\n> - [nested]: https://q.example"
		const { found, state } = decorate(doc)

		expect(marks(found, "cm-lp-link").map(([from, to]) => doc.slice(from, to))).toEqual(["a", "ref", "REF", "nested", "e"])
		expect(hidden(found).map(([from, to]) => doc.slice(from, to))).toEqual(
			expect.arrayContaining(["[", "][ref]", "[", "][]", "]", "]()"])
		)
		expect(linkAt(state, 1)).toBe("https://one.example")
		expect(linkAt(state, doc.indexOf("ref][]"))).toBe("https://one.example")
		expect(linkAt(state, doc.indexOf("REF"))).toBe("https://one.example")
		expect(linkAt(state, doc.indexOf("nested"))).toBe("https://q.example")
		expect(linkAt(state, doc.indexOf("e]()"))).toBeNull()
	})

	it("resolves a label that wraps inside a quote", () => {
		const doc = "> see [q\n> r], [text][q\n> r] and [q\n> r][]\n\n[s t]\n\n[q r]: https://x.example\n\n> [S\n> T]: https://y.example"
		const { found, state } = decorate(doc)

		expect(marks(found, "cm-lp-link").map(([from, to]) => doc.slice(from, to))).toEqual(["q\n> r", "text", "q\n> r", "s t"])
		expect(linkAt(state, doc.indexOf("q\n"))).toBe("https://x.example")
		expect(linkAt(state, doc.indexOf("text"))).toBe("https://x.example")
		expect(linkAt(state, doc.indexOf("s t"))).toBe("https://y.example")
		// A ">" of the label's own stays.
		expect(marks(decorate("[q > r]\n\n[q r]: https://x.example").found, "cm-lp-link")).toEqual([])
	})

	it("opens a link's destination, not the URL its text shows", () => {
		const doc = "[https://a.example](https://b.example) [https://c.example] [**https://d.example**](https://e.example)"
		const { found, state } = decorate(doc)

		expect(linkAt(state, 4)).toBe("https://b.example")
		// Undefined brackets around a bare URL: the URL alone is the link.
		expect(linkAt(state, doc.indexOf("c.example"))).toBe("https://c.example")
		expect(hidden(found)).not.toContainEqual([39, 40])
		expect(linkAt(state, doc.indexOf("d.example"))).toBe("https://e.example")
	})

	it("draws a reference image from its definition, under the host's policy", () => {
		const doc = "![][image1] ![image1][] ![image1] ![r]\n\n[image1]: <data:image/png;base64,AAAA>\n[r]: https://example.com/a.png"

		expect(widgets(decorate(doc).found, ImageWidget).map(({ widget }) => [widget.src, widget.alt])).toEqual([
			["data:image/png;base64,AAAA", ""],
			["data:image/png;base64,AAAA", "image1"],
			["data:image/png;base64,AAAA", "image1"],
			[null, "r"]
		])
	})

	it("finds definitions the parse has not reached, but none in a fence", () => {
		const filler = "word ".repeat(20).trim()
		const body = Array.from({ length: 4000 }, () => filler).join("\n\n")
		const doc = `![][image1] [doc] [code] [note]\n\n${body}\n\n\`\`\`\n[code]: https://no.example\n\`\`\`\n\n[note]: plain words\n\n[image1]: <data:image/png;base64,AAAA>\n[doc]: https://yes.example "Title"`
		const state = EditorState.create({ doc, extensions: [MARKDOWN] })

		expect(syntaxTree(state).length).toBeLessThan(doc.indexOf("[code]:"))

		const found: Found[] = []

		buildLivePreview(state, 0, 100, false, CONFIG).decorations.between(0, 100, (from, to, decoration) => {
			found.push({ from, to, spec: specOf(decoration) })
		})

		expect(widgets(found, ImageWidget).map(({ widget }) => widget.src)).toEqual(["data:image/png;base64,AAAA"])
		expect(marks(found, "cm-lp-link").map(([from, to]) => doc.slice(from, to))).toEqual(["doc"])
		expect(linkAt(state, doc.indexOf("doc"))).toBe("https://yes.example")
	})

	it("reads fences past the parse as the grammar does", () => {
		const body = Array.from({ length: 4000 }, () => "word ".repeat(20).trim()).join("\n\n")
		const target = (tail: string): string | null => {
			const doc = `[r]\n\n${body}\n\n${tail}\n\n[r]: https://yes.example`
			const state = EditorState.create({ doc, extensions: [MARKDOWN] })

			expect(syntaxTree(state).length).toBeLessThan(doc.length - tail.length - 100)

			return linkAt(state, 1)
		}

		// No fence at all.
		expect(target("```foo``` is code")).toBe("https://yes.example")
		expect(target("    ```")).toBe("https://yes.example")
		expect(target("- item\n\n      ```")).toBe("https://yes.example")
		// An unclosed fence ends with its quote or list item.
		expect(target("> ```\n> code")).toBe("https://yes.example")
		expect(target("- ```\n  code\n\n  [r]: https://no.example")).toBe("https://yes.example")
		expect(target("1. a\n   - b\n\n     ```\n     [r]: https://no.example\n\n2. c")).toBe("https://yes.example")
		// Only a line of the fence's own container closes it, with no info and as many marks.
		expect(target("```\n> ```\n[r]: https://no.example\n```")).toBe("https://yes.example")
		expect(target("```\n- ```\n[r]: https://no.example\n```")).toBe("https://yes.example")
		expect(target("````\n```\n    ````\n~~~~\n```` js\n[r]: https://no.example\n````")).toBe("https://yes.example")
		expect(target("> ~~~\n> [r]: https://no.example\n> ~~~")).toBe("https://yes.example")
		// Indented code.
		expect(target("    [r]: https://no.example")).toBe("https://yes.example")
		expect(target("> 1. [r]: https://first.example")).toBe("https://first.example")
		expect(target("```\nnever closed")).toBeNull()
	})

	it("shows an image under the host's policy, its source where the cursor is", () => {
		const data = "![dot](data:image/png;base64,AA)"
		const remote = "![logo](https://example.com/logo.png)"

		expect(widgets(decorate(data).found, ImageWidget).map(({ widget }) => widget.src)).toEqual(["data:image/png;base64,AA"])
		expect(widgets(decorate(remote).found, ImageWidget).map(({ widget }) => [widget.src, widget.missing])).toEqual([
			[null, "not loaded: logo"]
		])
		expect(widgets(decorate(remote, { cursor: 3 }).found, ImageWidget)).toEqual([])
	})

	it("draws bullets, keeps numbers and turns task markers into boxes", () => {
		const doc = "- one\n1. two\n- [ ] three\n- [x] four"
		const { found } = decorate(doc)

		expect(found.filter(({ spec }) => spec.widget === BULLET).map(({ from, to }) => [from, to])).toEqual([[0, 1]])
		expect(marks(found, "cm-lp-list-number")).toEqual([[6, 8]])
		expect(widgets(found, CheckboxWidget).map(({ widget, from }) => [from, widget.checked])).toEqual([
			[15, false],
			[27, true]
		])
		// The "- " before a box is hidden with it.
		expect(hidden(found)).toContainEqual([13, 15])
	})

	it("toggles a task as one undo step of its own", () => {
		let state = stateOf("- [ ] task")

		state = state.update({ changes: { from: state.doc.length, insert: "s" }, userEvent: "input.type" }).state

		const spec = toggleTask(state, 2)

		expect(spec).not.toBeNull()

		if (spec === null) {
			return
		}

		state = state.update(spec).state

		expect(state.doc.toString()).toBe("- [x] tasks")
		expect(undoDepth(state)).toBe(2)

		let undone = state

		undo({
			state,
			dispatch: tr => {
				undone = tr.state
			}
		})

		expect(undone.doc.toString()).toBe("- [ ] tasks")
		expect(toggleTask(state, 0)).toBeNull()
	})

	it("disables the box of a read-only document", () => {
		const state = EditorState.create({ doc: "- [ ] a", extensions: [MARKDOWN, EditorState.readOnly.of(true)] })

		ensureSyntaxTree(state, state.doc.length, 5000)

		const built = buildLivePreview(state, 0, state.doc.length, false, CONFIG)
		const boxes: CheckboxWidget[] = []

		built.decorations.between(0, state.doc.length, (_from, _to, decoration) => {
			const widget = specOf(decoration).widget

			if (widget instanceof CheckboxWidget) {
				boxes.push(widget)
			}
		})

		expect(boxes.map(box => box.readOnly)).toEqual([true])
	})

	it("draws blockquotes and rules", () => {
		const doc = "> quoted\n\n---\n\nafter"
		const { found } = decorate(doc)

		expect(classesAt(found, 0)).toEqual(["cm-lp-quote"])
		expect(classesAt(found, 10)).toEqual(["cm-lp-hr"])
		expect(hidden(found)).toEqual([
			[0, 2],
			[10, 13]
		])
	})

	it("hides the quote marks inside quoted code, tables and HTML", () => {
		const visible = (doc: string, cursor?: number): string => {
			const { found, state } = decorate(doc, cursor === undefined ? {} : { cursor })
			let text = state.doc.toString()

			for (const { from, to, spec } of found
				.filter(({ from, to, spec }) => to > from && spec.class === undefined)
				.sort((a, b) => b.from - a.from)) {
				text = text.slice(0, from) + (spec.widget instanceof FenceLabelWidget ? `<${spec.widget.language}>` : "") + text.slice(to)
			}

			return text
		}
		const fence = "> ```js\n> const a = 1\n> ```\n> after"

		expect(visible(fence)).toBe("<js>\nconst a = 1\n\nafter")
		expect(classesAt(decorate(fence).found, 22)).toContain("cm-lp-fence-end")
		expect(visible("> > ```js\n> > a\n> > ```")).toBe("<js>\na\n")
		expect(visible("> ```js\n> never closed")).toBe("<js>\nnever closed")
		expect(visible(">     code\n>     more")).toBe("    code\n    more")
		expect(visible("> | a |\n> |---|\n> | 1 |")).toBe("| a |\n|---|\n| 1 |")
		expect(visible("> <div>\n> hi\n> </div>")).toBe("<div>\nhi\n</div>")
		expect(visible("> `a\n> b`")).toBe("a\nb")
		// The cursor in the fence shows its source.
		expect(visible(fence, 12)).toBe(fence.replace("> ", "").replace("> after", "after"))
		// A quoted formula or diagram stays source: a block widget covers whole lines only.
		expect(widgets(decorate("> ```math\n> x\n> ```").found, EmbedWidget)).toEqual([])
	})

	it("renders a table as a grid, and as its source once the cursor enters", () => {
		const doc = "| a | **b** |\n| :-- | --: |\n| 1 | |\n\nafter"
		const { found, blocks } = decorate(doc)
		const tables = widgets(found, TableWidget)
		const table = tables[0]?.widget

		expect(tables.map(({ from, to }) => [from, to])).toEqual([[0, 35]])
		expect(blocks).toEqual([{ from: 0, to: 35 }])
		expect(table?.model.align).toEqual(["left", "right"])
		expect(table?.model.header.map(cell => cell.map(run => [run.text, run.strong]))).toEqual([[["a", false]], [["b", true]]])
		expect(table?.model.rows.map(row => row.map(cell => cell.map(run => run.text).join("")))).toEqual([["1", ""]])

		const inside = decorate(doc, { cursor: 3 })

		expect(widgets(inside.found, TableWidget)).toEqual([])
		expect(classesAt(inside.found, 0)).toEqual(["cm-lp-table-source"])
	})

	it("reads a cell's code, links and formulas as the Read view does", () => {
		const doc = [
			"| h | **k** |",
			"| --- | --- |",
			"| `x \\| y` `a \\|\\| b` | c \\| d |",
			"| https://a.example | <https://b.example> |",
			"| arr[0] [a][nope] ![i] | [t](u) [**r**][ref] [^1] ![i][ref] |",
			"| $a*b \\| c*d$ and **$x$** | `$y$` $5 and $10 |",
			"",
			"[ref]: https://r.example"
		].join("\n")
		const table = widgets(decorate(doc).found, TableWidget)[0]?.widget
		const cells = (table?.model.rows ?? []).map(row =>
			row.map(cell =>
				cell.map(run =>
					[
						run.text,
						...(["strong", "em", "code", "footnote", "math"] as const).filter(style => run[style]),
						...(run.link === null ? [] : [linkAt(stateOf(doc), run.link)])
					].join(":")
				)
			)
		)

		expect(cells).toEqual([
			[
				["x | y:code", " ", "a || b:code"],
				["c ", "| d"]
			],
			[["https://a.example:https://a.example"], ["https://b.example:https://b.example"]],
			[
				["arr", "[0", "]", " ", "[a", "]", "[nope]", " ", "![i", "]"],
				["t:u", " ", "r:strong:https://r.example", " ", "1:footnote", " ", "i"]
			],
			[
				["a*b \\| c*d:math", " and ", "x:strong:math"],
				["$y$:code", " $5 and $10"]
			]
		])

		const plain = widgets(decorate(doc, { config: { ...CONFIG, math: null } }).found, TableWidget)[0]?.widget

		expect(plain?.model.rows.flat(2).some(run => run.math)).toBe(false)
	})

	it("reads a table's cells only once they are drawn, from the text it was built for", () => {
		const doc = "| a |\n|---|\n| [x] |\n\nafter"
		const state = stateOf(doc)
		const slices = vi.spyOn(state, "sliceDoc")
		const config = { ...CONFIG, math: null }
		const tableOf = (at: EditorState): TableWidget | undefined => {
			const found: Found[] = []

			buildLivePreview(at, 0, at.doc.length, false, config).decorations.between(0, at.doc.length, (from, to, decoration) => {
				found.push({ from, to, spec: specOf(decoration) })
			})

			return widgets(found, TableWidget)[0]?.widget
		}
		const table = tableOf(state)

		// Its source alone.
		expect(slices).toHaveBeenCalledTimes(1)
		expect(table?.model.rows[0]?.[0]?.map(run => run.text)).toEqual(["[x", "]"])
		expect(table?.model).toBe(table?.model)

		const next = tableOf(stateOf(`${doc} more`))
		const defined = tableOf(stateOf(`${doc}\n\n[x]: https://x.example`))

		if (table === undefined || next === undefined || defined === undefined) {
			throw new Error("no table")
		}

		expect(next.eq(table)).toBe(true)
		// A definition elsewhere turns the cell's brackets into a link.
		expect(defined.eq(table)).toBe(false)
	})

	it("keeps a fence's code, its fences shown as its language until the cursor enters", () => {
		const doc = "```ts\nconst a = 1\n```\n\nafter"
		const { found } = decorate(doc)

		expect(classesAt(found, 0)).toEqual(["cm-lp-fence", "cm-lp-fence-start"])
		expect(classesAt(found, 6)).toEqual(["cm-lp-fence"])
		expect(widgets(found, FenceLabelWidget).map(({ widget, from, to }) => [widget.language, from, to])).toEqual([["ts", 0, 5]])
		expect(hidden(found)).toEqual([[18, 21]])
		expect(widgets(decorate(doc, { cursor: 8 }).found, FenceLabelWidget)).toEqual([])
	})

	it("draws a mermaid fence and formulas where the host renders them", () => {
		const doc = "```mermaid\ngraph TD; A-->B\n```\n\nprice $5 and $10, area $x^2$\n\n$$\na+b\n$$"
		const { found, blocks } = decorate(doc)
		const embeds = widgets(found, EmbedWidget).map(({ widget }) => [widget.source, widget.display, widget.render === renderMermaid])

		expect(embeds).toEqual([
			["graph TD; A-->B", true, true],
			["x^2", false, false],
			["a+b", true, false]
		])
		expect(blocks.length).toBe(2)

		const plain = decorate(doc, { config: { ...CONFIG, math: null, mermaid: null } })

		expect(widgets(plain.found, EmbedWidget)).toEqual([])
	})

	it("draws formulas in headings and task items, and leaves their source alone", () => {
		const sources = (doc: string, cursor?: number): string[] =>
			widgets(decorate(doc, cursor === undefined ? {} : { cursor }).found, EmbedWidget).map(({ widget }) => widget.source)
		const heading = "## Solving $a*b*c$ now"

		expect(sources(heading)).toEqual(["a*b*c"])
		expect(hidden(decorate(heading).found)).toEqual([[0, 3]])
		// Another place on the line keeps the formula drawn; in it, its source shows whole.
		expect(sources(heading, heading.length)).toEqual(["a*b*c"])
		expect(sources(heading, 14)).toEqual([])
		expect(marks(decorate(heading, { cursor: 14 }).found, "cm-lp-em")).toEqual([])
		expect(sources("Sum $x_1$ of $\\{a\\}$\n===")).toEqual(["x_1", "\\{a\\}"])
		expect(sources("- [ ] solve $x*y*z$")).toEqual(["x*y*z"])
		expect(widgets(decorate("- [ ] solve $x*y*z$").found, CheckboxWidget).length).toBe(1)
		expect(sources("# Price $5 and $10")).toEqual([])
		expect(widgets(decorate(heading, { config: { ...CONFIG, math: null } }).found, EmbedWidget)).toEqual([])
	})

	it("draws a ```math fence as display math, its source shown while the cursor is in it", () => {
		const doc = "```math\nx = 1\ny = 2\n```\n\n~~~Math\nz\n~~~"
		const { found, blocks } = decorate(doc)
		const embeds = widgets(found, EmbedWidget).map(({ widget }) => [widget.source, widget.display, widget.render === renderMath])

		expect(embeds).toEqual([
			["x = 1\ny = 2", true, true],
			["z", true, true]
		])
		expect(blocks.length).toBe(2)
		expect(widgets(found, FenceLabelWidget)).toEqual([])

		const editing = decorate(doc, { cursor: 9 })

		expect(widgets(editing.found, EmbedWidget).map(({ widget }) => widget.source)).toEqual(["z"])
		expect(classesAt(editing.found, 0)).toEqual(["cm-lp-fence", "cm-lp-fence-start"])

		// Without math, a code block like any other.
		const plain = decorate(doc, { config: { ...CONFIG, math: null } })

		expect(widgets(plain.found, EmbedWidget)).toEqual([])
		expect(widgets(plain.found, FenceLabelWidget).map(({ widget }) => widget.language)).toEqual(["math", "Math"])
	})

	it("decorates only the stretch asked for", () => {
		const doc = Array.from({ length: 2000 }, (_, index) => `# Heading ${String(index)}`).join("\n")
		const state = stateOf(doc)
		const from = state.doc.line(1000).from
		const to = state.doc.line(1010).to
		const built = buildLivePreview(state, from, to, false, CONFIG)
		const lines = new Set<number>()

		built.decorations.between(0, state.doc.length, pos => {
			lines.add(state.doc.lineAt(pos).number)
		})

		expect([...lines].sort((a, b) => a - b)).toEqual(Array.from({ length: 11 }, (_, index) => 1000 + index))
	})
})
