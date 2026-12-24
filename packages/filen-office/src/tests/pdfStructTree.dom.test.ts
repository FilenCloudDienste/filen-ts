// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest"
import { buildStructTree } from "../react/pdf/structTree"
import { pageStructTree } from "../dom/pdf/structGate"
import { PdfFinder } from "../dom/pdf/find"

// A tagged page's structure tree as the accessible tree in its canvas (react/pdf/structTree.ts), over the text layer's
// marked content spans as pdf.js's TextLayer writes them.

const DIMS = { pageHeight: 800, pageX: 0, pageY: 0 }

function textLayer(ids: readonly string[]): HTMLElement {
	const container = document.createElement("div")

	for (const id of ids) {
		const span = document.createElement("span")

		span.className = "markedContent"
		span.id = id
		span.textContent = `text of ${id}`
		container.append(span)
	}

	return container
}

const TREE = {
	role: "Root",
	children: [
		{
			role: "Document",
			children: [
				{ role: "H1", children: [{ type: "content", id: "p0R_mc0" }] },
				{ role: "P", children: [{ type: "content", id: "p0R_mc1" }] },
				{
					role: "Table",
					children: [
						{
							role: "TR",
							children: [
								{ role: "TH", structId: "h1", children: [{ type: "content", id: "p0R_mc2" }] },
								{ role: "TD", headers: ["h1"], children: [{ type: "content", id: "p0R_mc3" }] }
							]
						}
					]
				},
				{ role: "Figure", alt: "A chart", bbox: [10, 20, 110, 220], children: [{ type: "content", id: "p0R_mc4" }] },
				{
					role: "Link",
					children: [
						{ type: "content", id: "p0R_mc5" },
						{ type: "annotation", id: "15R" }
					]
				}
			]
		}
	]
}

describe("the structure tree", () => {
	it("gives roles, heading levels, table headers and figure labels, its ids prefixed", () => {
		const built = buildStructTree(document, TREE, { rawDims: DIMS, idPrefix: "doc1-" })

		expect(built).not.toBeNull()

		const root = built?.root ?? document.createElement("span")
		const heading = root.querySelector('[role="heading"]')

		expect(root.classList.contains("structTree")).toBe(true)
		expect(heading?.getAttribute("aria-level")).toBe("1")
		expect(heading?.getAttribute("aria-owns")).toBe("doc1-p0R_mc0")
		expect(root.querySelector('[role="paragraph"]')?.getAttribute("aria-owns")).toBe("doc1-p0R_mc1")
		expect(root.querySelector('[role="table"]')).not.toBeNull()

		const header = root.querySelector('[role="columnheader"]')

		expect(header?.id).toBe("doc1-s0")
		expect(root.querySelector('[role="cell"]')?.getAttribute("aria-describedby")).toBe("doc1-s0")
		expect(root.querySelector('[role="figure"]')?.getAttribute("aria-owns")).toBe("doc1-p0R_mc4")

		const link = root.querySelector('[role="link"]')

		// The annotation node is dropped: only the link's text is owned.
		expect(link?.getAttribute("aria-owns")).toBe("doc1-p0R_mc5")
		expect(root.innerHTML).not.toContain("15R")

		const container = textLayer(["p0R_mc0", "p0R_mc1", "p0R_mc4"])

		built?.applyToTextLayer(container)

		expect([...container.querySelectorAll(".markedContent")].map(span => span.id)).toEqual([
			"doc1-p0R_mc0",
			"doc1-p0R_mc1",
			"doc1-p0R_mc4"
		])

		const image = container.querySelector('#doc1-p0R_mc4 [role="img"]')

		expect(image?.getAttribute("aria-label")).toBe("A chart")
		expect((image as HTMLElement | null)?.style.top).toBe("calc(var(--total-scale-factor) * 580px)")
	})

	it("reads a formula's MathML through the host's sanitizer, else its text", () => {
		const formula = { role: "Formula", mathML: "<math><mi>x</mi></math>", children: [{ type: "content", id: "m0" }] }
		const sanitize = vi.fn((markup: string) => {
			const template = document.createElement("template")

			template.innerHTML = markup

			return template.content
		})
		const withMath = buildStructTree(document, formula, { rawDims: DIMS, idPrefix: "a-", sanitizeMathML: sanitize })
		const layer = textLayer(["m0"])

		withMath?.applyToTextLayer(layer)

		expect(sanitize).toHaveBeenCalledWith("<math><mi>x</mi></math>")
		expect(withMath?.root.querySelector("math")).not.toBeNull()
		expect(layer.querySelector("#a-m0")?.getAttribute("aria-hidden")).toBe("true")

		const plain = buildStructTree(document, formula, { rawDims: DIMS, idPrefix: "b-" })

		expect(plain?.root.querySelector("math")?.getAttribute("aria-owns")).toBe("b-m0")
	})

	it("builds nothing past the node cap or for no tree", () => {
		const wide = {
			role: "Document",
			children: Array.from({ length: 10 }, (_, index) => ({ type: "content", id: `c${String(index)}` }))
		}

		expect(buildStructTree(document, wide, { rawDims: DIMS, idPrefix: "x-", maxNodes: 10 })).toBeNull()
		expect(buildStructTree(document, wide, { rawDims: DIMS, idPrefix: "x-", maxNodes: 11 })).not.toBeNull()
		expect(buildStructTree(document, null, { rawDims: DIMS, idPrefix: "x-" })).toBeNull()
	})

	it("asks an untagged document's pages once, and every page of a tagged one", async () => {
		const untagged = {}
		const none = vi.fn(() => Promise.resolve(null))

		expect(await Promise.all([1, 2, 3].map(() => pageStructTree(untagged, { getStructTree: none })))).toEqual([null, null, null])
		expect(none).toHaveBeenCalledOnce()

		const tagged = {}
		const some = vi.fn(() => Promise.resolve(TREE))

		await Promise.all([1, 2, 3].map(() => pageStructTree(tagged, { getStructTree: some })))
		expect(some).toHaveBeenCalledTimes(3)
		expect(await pageStructTree({}, {})).toBeNull()
	})

	it("reads a page's tree once, however often the page comes back into view", async () => {
		const tagged = {}
		const read = vi.fn(() => Promise.resolve(TREE))
		const first = { getStructTree: read }
		const second = { getStructTree: read }

		await pageStructTree(tagged, first)
		await pageStructTree(tagged, second)
		await pageStructTree(tagged, second)
		await pageStructTree(tagged, first)
		expect(read).toHaveBeenCalledTimes(2)
	})

	it("finds in a tagged document's text read with its marked content, as the text layer reads it", async () => {
		// Read with marked content, the text splits into two items (a form XObject ended inside marked content).
		const page = (tagged: boolean) => ({
			getStructTree: () => Promise.resolve(tagged ? TREE : null),
			getTextContent: vi.fn((params?: { readonly includeMarkedContent?: boolean }) =>
				Promise.resolve({
					items:
						params?.includeMarkedContent === true
							? [
									{ type: "beginMarkedContentProps", id: "m0" },
									{ str: "alpha be" },
									{ str: "ta gamma" },
									{ type: "endMarkedContent" }
								]
							: [{ str: "alpha beta gamma" }]
				})
			)
		})
		const finder = (tagged: boolean) => {
			const pages = [page(tagged)]

			return {
				pages,
				finder: new PdfFinder({ numPages: 1, getPage: () => Promise.resolve(pages[0]) } as never)
			}
		}
		const tagged = finder(true)
		const result = await tagged.finder.search("gamma", false, { aborted: false })

		expect(tagged.pages[0]?.getTextContent).toHaveBeenCalledWith({ includeMarkedContent: true })
		// Page 1, in the text layer's second span, characters 3 to 8.
		expect(Array.from(result?.matches ?? [])).toEqual([1, 1, 3, 1, 8])

		const plain = finder(false)

		await plain.finder.search("gamma", false, { aborted: false })
		expect(plain.pages[0]?.getTextContent).toHaveBeenCalledWith(undefined)
	})

	it("searches a tagged document reading only its first page's tree", async () => {
		const getStructTree = vi.fn(() => Promise.resolve(TREE))
		const pages = Array.from({ length: 3 }, () => ({
			getStructTree,
			getTextContent: vi.fn(() => Promise.resolve({ items: [{ str: "alpha" }] }))
		}))
		const finder = new PdfFinder({ numPages: 3, getPage: (page: number) => Promise.resolve(pages[page - 1]) } as never)

		await finder.search("alpha", false, { aborted: false })

		expect(getStructTree).toHaveBeenCalledOnce()

		for (const page of pages) {
			expect(page.getTextContent).toHaveBeenCalledExactlyOnceWith({ includeMarkedContent: true })
		}
	})
})
