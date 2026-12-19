import { afterEach, describe, expect, it } from "vitest"
import * as mupdf from "mupdf"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { PDF_DESKTOP_MEMORY } from "../../core/pdfedit"
import type { PdfLinkInfo } from "../../core/pdfedit/annotations"
import type { PdfEngineClient } from "../../dom/pdfedit/client"
import { makePdf } from "./fixtures"
import { startEngine, stopEngines, upload } from "./harness"
import { budget } from "../timing"

// Link annotations made, pointed elsewhere, moved and removed through the engine: each one undoable step, a refused
// URL, a missing page or bookmark and a locked link refused, the page's links read back by the link tool, the text
// layer and pdf.js from the saved file.

afterEach(stopEngines)

const TIMEOUT = budget(60_000)

// Three pages: the second turned a quarter (its page space is not its user space), the first with a locked link.
function linkPdf(): Uint8Array {
	const document = mupdf.Document.openDocument(makePdf({ pages: 3 }), "application/pdf").asPDF()

	if (document === null) throw new Error("not a PDF")

	document.findPage(1).put("Rotate", 90)

	const locked = document.addObject({
		Type: "Annot",
		Subtype: "Link",
		Rect: [400, 800, 500, 830],
		F: 128,
		A: { S: "URI", URI: document.newString("https://example.com/locked") }
	})

	document.findPage(0).put("Annots", [locked])

	const bytes = document.saveToBuffer("compress").asUint8Array().slice()

	document.destroy()

	return bytes
}

async function links(client: PdfEngineClient, page: number): Promise<readonly PdfLinkInfo[]> {
	return (await client.call("links", { pages: [page] }))[0]?.links ?? []
}

function near(rect: readonly number[], expected: readonly number[]): void {
	expect(rect).toHaveLength(4)
	rect.forEach((value, index) => {
		expect(value).toBeCloseTo(expected[index] ?? Number.NaN, 3)
	})
}

describe("link commands in the engine", () => {
	it(
		"adds links to a URL, a page and a bookmark, changes, moves and removes them, each one undoable step",
		async () => {
			const source = linkPdf()
			const engine = startEngine(source)

			await engine.open()

			const [locked] = await links(engine.client, 0)

			expect(locked).toMatchObject({ locked: true, target: { kind: "uri", uri: "https://example.com/locked" } })
			near(locked?.rect ?? [], [400, 12, 500, 42])

			const web = await engine.client.call("dispatch", {
				command: "links.add",
				args: { page: 0, rect: [72, 100, 272, 130], destination: { kind: "uri", uri: " https://filen.io/docs " } }
			})

			expect(web.pages).toEqual([0])
			expect(web.state).toMatchObject({ dirty: true, undoLabel: "links.add", changes: ["annotate"] })

			const toPage = await engine.client.call("dispatch", {
				command: "links.add",
				args: { page: 0, rect: [72, 200, 272, 230], destination: { kind: "page", page: 2 } }
			})

			await engine.client.call("dispatch", {
				command: "outline.add",
				args: { parent: [], index: 0, title: "Chapter", page: 1 }
			})

			// On the turned page: its page-space rect comes back as given.
			const toBookmark = await engine.client.call("dispatch", {
				command: "links.add",
				args: { page: 1, rect: [100, 50, 300, 90], destination: { kind: "bookmark", path: [0], was: "Chapter" } }
			})

			const first = await links(engine.client, 0)

			expect(first.map(link => [link.id, link.target])).toEqual([
				[locked?.id, { kind: "uri", uri: "https://example.com/locked" }],
				[web.created?.id, { kind: "uri", uri: "https://filen.io/docs" }],
				[toPage.created?.id, { kind: "page", page: 2 }]
			])
			near(first[1]?.rect ?? [], [72, 100, 272, 130])

			const second = await links(engine.client, 1)

			expect(second).toHaveLength(1)
			expect(second[0]).toMatchObject({ id: toBookmark.created?.id, target: { kind: "page", page: 1 }, locked: false })
			near(second[0]?.rect ?? [], [100, 50, 300, 90])

			// The text layer (the viewer's links after the swap) follows.
			expect((await engine.client.call("text", { page: 0 })).links).toEqual(
				expect.arrayContaining([expect.objectContaining({ url: "https://filen.io/docs" }), expect.objectContaining({ page: 2 })])
			)

			// Pointed elsewhere and moved, in one step.
			const changed = await engine.client.call("dispatch", {
				command: "links.set",
				args: { page: 0, id: web.created?.id, rect: [80, 300, 180, 320], destination: { kind: "page", page: 1 } }
			})

			expect(changed.pages).toEqual([0])

			const moved = (await links(engine.client, 0)).find(link => link.id === web.created?.id)

			expect(moved?.target).toEqual({ kind: "page", page: 1 })
			near(moved?.rect ?? [], [80, 300, 180, 320])

			await engine.client.call("dispatch", { command: "links.delete", args: { page: 0, id: toPage.created?.id } })
			expect((await links(engine.client, 0)).map(link => link.id)).toEqual([locked?.id, web.created?.id])

			await engine.client.call("undo", {})
			expect((await links(engine.client, 0)).map(link => link.id)).toEqual([locked?.id, web.created?.id, toPage.created?.id])

			await engine.client.call("undo", {})
			expect((await links(engine.client, 0)).find(link => link.id === web.created?.id)?.target).toEqual({
				kind: "uri",
				uri: "https://filen.io/docs"
			})

			await engine.client.call("redo", {})

			// Saved, read back by pdf.js.
			const begun = await engine.client.call("saveBegin", {
				inputBytes: source.length,
				memory: PDF_DESKTOP_MEMORY,
				invalidateConfirmed: false
			})

			if (begun.status !== "written") throw new Error("refused")

			const { bytes } = await upload(engine.client)

			await engine.client.call("saveEnd", { outcome: "saved", next: "continue" })

			const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 })
			const pdf = await task.promise
			const read = (await (await pdf.getPage(1)).getAnnotations({ intent: "any" })) as {
				subtype: string
				url?: string
				dest?: unknown
			}[]

			expect(read.filter(annotation => annotation.subtype === "Link")).toHaveLength(3)
			expect(read.find(annotation => annotation.url === "https://example.com/locked")).toBeDefined()
			expect(read.filter(annotation => annotation.dest !== undefined)).toHaveLength(2)
			await task.destroy()
		},
		TIMEOUT
	)

	it(
		"refuses a disallowed URL, a missing page or bookmark, a locked link and malformed arguments",
		async () => {
			const engine = startEngine(linkPdf())

			await engine.open()

			const [locked] = await links(engine.client, 0)
			const add = (destination: unknown, rect: unknown = [10, 10, 100, 40]) =>
				engine.client.call("dispatch", { command: "links.add", args: { page: 0, rect, destination } })

			for (const uri of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "https:/no-host"]) {
				await expect(add({ kind: "uri", uri })).rejects.toMatchObject({ failure: "badRequest" })
			}

			await expect(add({ kind: "uri", uri: "   " })).rejects.toMatchObject({ failure: "badRequest" })
			await expect(add({ kind: "page", page: 3 })).rejects.toMatchObject({ failure: "badRequest" })
			await expect(add({ kind: "bookmark", path: [0], was: "Nowhere" })).rejects.toMatchObject({ failure: "badRequest" })
			await expect(add({ kind: "page", page: 0 }, [10, 10, 10, 40])).rejects.toMatchObject({ failure: "badRequest" })
			await expect(add({ kind: "elsewhere" })).rejects.toMatchObject({ failure: "badRequest" })
			await expect(engine.client.call("dispatch", { command: "links.set", args: { page: 0, id: locked?.id } })).rejects.toMatchObject(
				{ failure: "badRequest" }
			)
			await expect(
				engine.client.call("dispatch", {
					command: "links.set",
					args: { page: 0, id: locked?.id, destination: { kind: "page", page: 1 } }
				})
			).rejects.toMatchObject({ failure: "notAllowed" })
			await expect(
				engine.client.call("dispatch", { command: "links.delete", args: { page: 0, id: locked?.id } })
			).rejects.toMatchObject({ failure: "notAllowed" })

			expect((await engine.client.call("state", {})).undoLabel).toBeNull()
			expect(await links(engine.client, 0)).toHaveLength(1)
		},
		TIMEOUT
	)
})
