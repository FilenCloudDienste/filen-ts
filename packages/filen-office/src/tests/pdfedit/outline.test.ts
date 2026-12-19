import { afterEach, describe, expect, it } from "vitest"
import * as mupdf from "mupdf"
import { outlinePath, pdfOutline } from "../../dom/pdf/outline"
import { insertPagesFrom } from "../../dom/pdfedit/pages"
import {
	addOutlineItem,
	deleteOutlineItem,
	moveOutlineItem,
	OutlineEditError,
	readOutline,
	renameOutlineItem,
	setOutlineItemPage
} from "../../dom/pdfedit/pages/outline"
import { openPdf } from "../docxPdfFixtures"
import { budget } from "../timing"
import { startEngine, stopEngines } from "./harness"
import { makeOrganisedPdf, makeOtherPdf } from "./pageFixtures"

// Bookmark edits on a live journaled MuPDF document: each one an undoable operation leaving a well-formed outline
// (links both ways, /Parent, /Count) that MuPDF and pdf.js read back as edited, items addressed as the viewer's
// flattened outline addresses them. Pages inserted from another file bring their bookmarks.

function open(bytes: Uint8Array): mupdf.PDFDocument {
	const doc = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()

	if (doc === null) throw new Error("not a PDF")

	doc.enableJournal()

	return doc
}

function op(doc: mupdf.PDFDocument, run: () => void): void {
	doc.beginOperation("outline")

	try {
		run()
		doc.endOperation()
	} catch (error) {
		doc.abandonOperation()
		throw error
	}
}

type MupdfOutlineItem = NonNullable<ReturnType<mupdf.Document["loadOutline"]>>[number]

// "-" per level, the title, "@" and the 1-based page (MuPDF's reading).
function titles(doc: mupdf.Document): string[] {
	const out: string[] = []
	const walk = (items: readonly MupdfOutlineItem[], depth: number): void => {
		for (const item of items) {
			out.push(`${"-".repeat(depth)}${item.title ?? ""}@${item.page === undefined ? "none" : String(item.page + 1)}`)
			walk(item.down ?? [], depth + 1)
		}
	}

	walk(doc.loadOutline() ?? [], 0)

	return out
}

interface TitleNode {
	readonly title: string
	readonly items: readonly TitleNode[]
}

function titleTree(nodes: readonly { readonly title: string; readonly items: readonly unknown[] }[]): TitleNode[] {
	return nodes.map(node => ({
		title: node.title,
		items: titleTree(node.items as readonly { readonly title: string; readonly items: readonly unknown[] }[])
	}))
}

function rootCount(doc: mupdf.PDFDocument): number {
	return doc.getTrailer().get("Root").get("Outlines").get("Count").asNumber()
}

// Each item's links agree: /Prev and /Next mirror each other, /Parent is the node holding it, /First and /Last its ends.
function wellLinked(doc: mupdf.PDFDocument): boolean {
	const check = (node: mupdf.PDFObject): boolean => {
		const items: mupdf.PDFObject[] = []
		let item = node.get("First")

		while (!item.isNull()) {
			items.push(item)
			item = item.get("Next")
		}

		const last = items.at(-1)

		if ((last === undefined) !== node.get("Last").isNull()) return false
		if (last !== undefined && last.asIndirect() !== node.get("Last").asIndirect()) return false

		return items.every((entry, index) => {
			const previous = items[index - 1]
			const prev = entry.get("Prev")

			return (
				entry.get("Parent").asIndirect() === node.asIndirect() &&
				(previous === undefined ? prev.isNull() : prev.asIndirect() === previous.asIndirect()) &&
				check(entry)
			)
		})
	}

	return check(doc.getTrailer().get("Root").get("Outlines"))
}

function save(doc: mupdf.PDFDocument): Uint8Array {
	return doc.saveToBuffer("garbage=compact").asUint8Array().slice()
}

// The other test PDF with top-level bookmarks to its pages.
function otherWithOutline(): Uint8Array {
	const doc = mupdf.Document.openDocument(makeOtherPdf(), "application/pdf").asPDF()

	if (doc === null) throw new Error("not a PDF")

	const outlines = doc.addObject({ Type: "Outlines" })
	const items = ["Other A", "Other B", "Other C"].map((title, page) => {
		const dest = doc.newArray()

		dest.push(doc.findPage(page))
		dest.push(doc.newName("Fit"))

		return doc.addObject({ Title: doc.newString(title), Parent: outlines, Dest: dest })
	})

	items.forEach((item, index) => {
		const next = items[index + 1]

		if (next !== undefined) {
			item.put("Next", next)
			next.put("Prev", item)
		}
	})
	outlines.put("First", items[0])
	outlines.put("Last", items.at(-1))
	outlines.put("Count", 3)
	doc.getTrailer().get("Root").put("Outlines", outlines)

	return doc.saveToBuffer("garbage=compact").asUint8Array().slice()
}

const START = ["Chapter 1@1", "Chapter 2@2", "-Section 2.1@3", "Chapter 3@3", "Chapter 4@4", "Chapter 5@5", "Chapter 6@6"]

describe("outline edits", () => {
	it("reads the outline as pdf.js does, each item at the address the viewer gives it", async () => {
		const bytes = makeOrganisedPdf()
		const doc = open(bytes)
		const pdf = await openPdf(bytes)
		const viewer = await pdf.getOutline()

		expect(titleTree(readOutline(doc))).toEqual(titleTree(viewer))

		const items = pdfOutline(viewer)
		const section = items.findIndex(item => item.title === "Section 2.1")

		expect(outlinePath(items, section)).toEqual([1, 0])
		// A page is referred to as pdf.js does, by its object.
		expect(readOutline(doc)[0]?.dest).toEqual(viewer[0]?.dest)
		expect(readOutline(doc)[0]?.dest?.[0]).toEqual({ num: doc.findPage(0).asIndirect(), gen: 0 })
		await pdf.loadingTask.destroy()
	})

	it("adds, renames, repoints, moves and deletes bookmarks, each undoable", async () => {
		const doc = open(makeOrganisedPdf())

		op(doc, () => {
			addOutlineItem(doc, [], 2, "Interlude", 4)
		})
		expect(titles(doc)).toEqual([...START.slice(0, 3), "Interlude@5", ...START.slice(3)])
		expect(rootCount(doc)).toBe(8)

		// The first item under a bookmark opens it.
		op(doc, () => {
			addOutlineItem(doc, [3], 0, "Section 3.1", 3)
		})
		expect(titles(doc)).toContain("-Section 3.1@4")
		expect(doc.loadOutline()?.[3]?.open).toBe(true)
		expect(rootCount(doc)).toBe(9)

		op(doc, () => {
			renameOutlineItem(doc, [1, 0], "Section 2.1", "Overview")
		})
		op(doc, () => {
			setOutlineItemPage(doc, [0], "Chapter 1", 5)
		})
		expect(titles(doc).slice(0, 3)).toEqual(["Chapter 1@6", "Chapter 2@2", "-Overview@3"])

		// Chapter 6 into Chapter 1, then Chapter 2 (with its section) after it.
		op(doc, () => {
			moveOutlineItem(doc, [6], "Chapter 6", [0], 0)
		})
		op(doc, () => {
			moveOutlineItem(doc, [1], "Chapter 2", [0], 1)
		})
		expect(titles(doc).slice(0, 5)).toEqual(["Chapter 1@6", "-Chapter 6@6", "-Chapter 2@2", "--Overview@3", "Interlude@5"])
		expect(wellLinked(doc)).toBe(true)

		op(doc, () => {
			deleteOutlineItem(doc, [0, 1], "Chapter 2")
		})
		expect(titles(doc).slice(0, 3)).toEqual(["Chapter 1@6", "-Chapter 6@6", "Interlude@5"])
		expect(rootCount(doc)).toBe(7)
		expect(wellLinked(doc)).toBe(true)

		const edited = titles(doc)

		for (let step = 0; step < 7; step++) doc.undo()

		expect(titles(doc)).toEqual(START)
		expect(rootCount(doc)).toBe(7)

		for (let step = 0; step < 7; step++) doc.redo()

		expect(titles(doc)).toEqual(edited)

		// What pdf.js reads of the saved file is what the editor reads.
		const pdf = await openPdf(save(doc))

		expect(titleTree(await pdf.getOutline())).toEqual(titleTree(readOutline(doc)))
		await pdf.loadingTask.destroy()
	})

	it("refuses an address the outline no longer has, and a move into the item's own items", () => {
		const doc = open(makeOrganisedPdf())
		const refused = (run: () => void): string | null => {
			try {
				op(doc, run)
			} catch (error) {
				return error instanceof OutlineEditError ? error.reason : "other"
			}

			return null
		}

		expect(refused(() => renameOutlineItem(doc, [0], "Chapter 2", "X"))).toBe("changed")
		expect(refused(() => deleteOutlineItem(doc, [9], "Chapter 9"))).toBe("noSuchItem")
		expect(refused(() => moveOutlineItem(doc, [1], "Chapter 2", [1, 0], 0))).toBe("intoItself")
		expect(titles(doc)).toEqual(START)
	})

	it("starts an outline in a document without one", () => {
		const doc = open(makeOtherPdf())

		op(doc, () => {
			addOutlineItem(doc, [], 0, "Start", 1)
		})
		expect(titles(doc)).toEqual(["Start@2"])
		expect(rootCount(doc)).toBe(1)
		expect(wellLinked(doc)).toBe(true)
	})

	it("brings the bookmarks of pages inserted from another file to where the pages went", () => {
		const doc = open(makeOrganisedPdf())
		const other = open(otherWithOutline())

		op(doc, () => {
			insertPagesFrom(doc, other, [0, 1], 2)
		})

		// "Other C" goes to a page not inserted.
		expect(titles(doc)).toEqual([
			"Chapter 1@1",
			"Chapter 2@2",
			"-Section 2.1@5",
			"Other A@3",
			"Other B@4",
			"Chapter 3@5",
			"Chapter 4@6",
			"Chapter 5@7",
			"Chapter 6@8"
		])
		expect(rootCount(doc)).toBe(9)
		expect(wellLinked(doc)).toBe(true)

		doc.undo()
		expect(titles(doc)).toEqual(START)

		// Into a document without bookmarks, at the end.
		const plain = open(makeOtherPdf())

		op(plain, () => {
			insertPagesFrom(plain, open(otherWithOutline()), [2], 3)
		})
		expect(titles(plain)).toEqual(["Other C@4"])
	})
})

// The destination of the first top-level bookmark titled `title`, as numbers and names ("null" for a null).
function destOf(doc: mupdf.PDFDocument, title: string): string[] {
	let item = doc.getTrailer().get("Root").get("Outlines").get("First")

	while (!item.isNull() && item.get("Title").asString() !== title) item = item.get("Next")

	const dest = item.get("Dest")
	const out: string[] = []

	for (let index = 1; index < dest.length; index++) {
		const entry = dest.get(index)

		out.push(entry.isName() ? entry.asName() : entry.isNumber() ? String(entry.asNumber()) : "null")
	}

	return out
}

describe("outline edge cases", () => {
	it("deletes and moves top-level items of an outline the catalog holds directly", () => {
		const doc = open(otherWithOutline())
		const catalog = doc.getTrailer().get("Root")
		const held = catalog.get("Outlines")
		const direct = doc.newDictionary()

		op(doc, () => {
			for (const key of ["Type", "First", "Last", "Count"]) direct.put(key, held.get(key))

			catalog.put("Outlines", direct)
		})
		expect(catalog.get("Outlines").isIndirect()).toBe(false)

		op(doc, () => {
			deleteOutlineItem(doc, [0], "Other A")
		})
		op(doc, () => {
			moveOutlineItem(doc, [1], "Other C", [], 0)
		})

		const outlines = catalog.get("Outlines")

		expect(outlines.isIndirect()).toBe(true)
		expect(titles(doc)).toEqual(["Other C@3", "Other B@2"])
		expect(rootCount(doc)).toBe(2)
		expect(wellLinked(doc)).toBe(true)
		// Each item's /Parent is the root by reference, not a copy of it.
		expect(outlines.get("First").get("Parent").isIndirect()).toBe(true)
		expect(outlines.get("First").get("Parent").asIndirect()).toBe(outlines.asIndirect())
	})

	it("points a new bookmark at the top of the page as shown, the other coordinate and the zoom left null", () => {
		const doc = open(makeOtherPdf())

		op(doc, () => {
			addOutlineItem(doc, [], 0, "Upright", 0)
		})
		expect(destOf(doc, "Upright")).toEqual(["XYZ", "null", "792", "null"])

		// Turned a quarter clockwise, the shown top is the page's left edge.
		op(doc, () => {
			doc.findPage(1).put("Rotate", 90)
			addOutlineItem(doc, [], 1, "Turned", 1)
		})
		expect(destOf(doc, "Turned")).toEqual(["XYZ", "0", "null", "null"])

		// Half a turn: the bottom edge; three quarters: the right edge.
		op(doc, () => {
			doc.findPage(0).put("Rotate", 180)
			setOutlineItemPage(doc, [0], "Upright", 0)
		})
		expect(destOf(doc, "Upright")).toEqual(["XYZ", "null", "0", "null"])

		op(doc, () => {
			doc.findPage(1).put("Rotate", 270)
			setOutlineItemPage(doc, [1], "Turned", 1)
		})
		expect(destOf(doc, "Turned")).toEqual(["XYZ", "612", "null", "null"])
	})

	it("leaves no copies of the bookmarks it drops when inserting pages from another file", () => {
		// The document's objects that are dictionaries after inserting a page.
		const dictionariesAfterInsert = (from: Uint8Array): number => {
			const doc = open(makeOrganisedPdf())

			op(doc, () => {
				insertPagesFrom(doc, open(from), [0], 0)
			})

			let count = 0

			for (let num = 1; num < doc.countObjects(); num++) {
				const object = doc.newIndirect(num).resolve()

				if (object.isDictionary()) count++
			}

			return count
		}

		// Of the three bookmarks only the one to the inserted page is copied (one more object), nothing left of the others.
		expect(dictionariesAfterInsert(otherWithOutline())).toBe(dictionariesAfterInsert(makeOtherPdf()) + 1)
	})
})

describe("outline commands", () => {
	afterEach(stopEngines)

	it(
		"runs bookmark edits as undoable commands and reads the outline back",
		async () => {
			const engine = startEngine(otherWithOutline())

			await engine.open()

			const top = async (): Promise<string[]> => (await engine.client.call("editOutline", {})).map(node => node.title)
			const added = await engine.client.call("dispatch", {
				command: "outline.add",
				args: { parent: [], index: 0, title: "  Cover ", page: 0 }
			})

			// No page redraws.
			expect(added.pages).toEqual([])
			expect(await top()).toEqual(["Cover", "Other A", "Other B", "Other C"])

			await engine.client.call("dispatch", { command: "outline.rename", args: { path: [0], was: "Cover", title: "Title page" } })
			expect((await top())[0]).toBe("Title page")

			// An address read before the rename no longer holds.
			await expect(
				engine.client.call("dispatch", { command: "outline.delete", args: { path: [0], was: "Cover" } })
			).rejects.toMatchObject({ failure: "badRequest" })
			await expect(
				engine.client.call("dispatch", { command: "outline.add", args: { parent: [], index: 0, title: "   ", page: 0 } })
			).rejects.toMatchObject({ failure: "badRequest" })
			await expect(
				engine.client.call("dispatch", { command: "outline.setPage", args: { path: [0], was: "Title page", page: 99 } })
			).rejects.toMatchObject({ failure: "badRequest" })

			await engine.client.call("undo", {})
			await engine.client.call("undo", {})
			expect(await top()).toEqual(["Other A", "Other B", "Other C"])
			expect((await engine.client.call("state", {})).undoLabel).toBeNull()
		},
		budget(60_000)
	)
})
