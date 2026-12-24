import { MessageChannel } from "node:worker_threads"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as mupdf from "mupdf"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { PDF_DESKTOP_MEMORY } from "../../core/pdfedit"
import { buildPdfCms, type PdfSigningIdentity } from "../../core/pdfsign"
import { cmsCapacity } from "../../core/pdfsign/cmsBuild"
import { matchPdfFont } from "../../core/pdfedit/fontMatch"
import { PdfEngineError, type PdfEngineClient } from "../../dom/pdfedit/client"
import { TEXT_EDIT_UNSAFE, type PdfSignFieldArgs } from "../../dom/pdfedit/commands/index"
import type { PdfSignPort } from "../../dom/pdfedit/protocol"
import { narrowTarget, newTextFrame } from "../../dom/pdfedit/textEdit/target"
import { pdfSignatureFields } from "../../dom/pdf/signatureFields"
import { makeFormPdf, makePdf } from "./fixtures"
import { startEngine, stopEngines, upload, verifier } from "./harness"
import { localEdit } from "./localEdit"
import { scannedPdf, textPage } from "./ocrFixtures"
import { LATIN_CONTENT, LINE, makeDocument, save, SECOND } from "./textEditFixtures"
import { signedFixture } from "../pdfSignFixtures"
import { loadIdentity, signingSubtle, verifySigned } from "../pdfSignCreateFixtures"
import { budget } from "../timing"

// The tools' engine requests and commands end to end in an engine worker with the real MuPDF: text edited and added,
// recognised text laid over a page, a certificate signature placed and signed by a signing save, and the editor
// checking the file's signatures.

afterEach(stopEngines)

const TIMEOUT = budget(60_000)
// Helvetica's first line, display space (y down, A4).
const LINE_POINT: readonly [number, number] = [100, 842 - 722 - 4]

async function pageText(bytes: Uint8Array, password?: string): Promise<string> {
	const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0, ...(password === undefined ? {} : { password }) })
	const document = await task.promise
	const content = await (await document.getPage(1)).getTextContent()

	await task.destroy()

	return content.items.map(item => ("str" in item ? item.str : "")).join(" ")
}

function mupdfFinds(bytes: Uint8Array, word: string): boolean {
	const document = new mupdf.PDFDocument(bytes.slice())
	const page = document.loadPage(0)
	const found = page.search(word, "").length > 0

	page.destroy()
	document.destroy()

	return found
}

async function failureOf(call: Promise<unknown>): Promise<PdfEngineError> {
	try {
		await call
	} catch (error) {
		if (error instanceof PdfEngineError) return error

		throw error
	}

	throw new Error("the call did not fail")
}

// A plain save to the end, kept as a new version. `removesContent`: what the save says of content removed since the
// last one (the earlier-versions warning).
async function saveVersion(client: PdfEngineClient, size: number, removesContent = false): Promise<Uint8Array> {
	const begun = await client.call("saveBegin", { inputBytes: size, memory: PDF_DESKTOP_MEMORY, invalidateConfirmed: false })

	expect(begun).toMatchObject({ status: "written", removesContent })

	const { uploaded, bytes } = await upload(client)

	expect(uploaded).toBe(true)
	await client.call("saveEnd", { outcome: "saved", next: "continue" })

	return bytes
}

describe("editing text in the engine", () => {
	it(
		"replaces a word, undoes and redoes it, and saves it where pdf.js reads it",
		async () => {
			const bytes = save(makeDocument({ pages: [{ content: LATIN_CONTENT }] }))
			const engine = startEngine(bytes)

			await engine.open()

			const hit = await engine.client.call("textHit", { page: 0, point: LINE_POINT, unit: "line" })

			if (hit.kind !== "target") throw new Error("no text under the point")

			expect(hit.target.text).toBe(LINE)

			const start = hit.target.text.indexOf("brave")
			const word = narrowTarget(hit.target, start, start + 5)

			if (word === null) throw new Error("no glyphs for the word")

			expect(word.chars.map(char => char.c).join("")).toBe("brave")

			const overlay = await engine.client.call("textPrepare", { source: word, text: "bold", style: {} })

			expect(overlay?.bytes).toBeInstanceOf(Uint8Array)
			expect(overlay?.width).toBeGreaterThan(0)

			// Only the word's glyphs replaced, the overlay laid out at the word's origin.
			let result = await engine.client.call("dispatch", {
				command: "textEdit.replace",
				args: { page: 0, chars: word.chars, overlay: overlay?.bytes }
			})

			expect(result.pages).toEqual([0])
			expect(result.state).toMatchObject({ dirty: true, canUndo: true, undoLabel: "textEdit.replace" })

			let lines = (await engine.client.call("text", { page: 0 })).lines
			let text = lines.map(line => line.str).join("\n")
			const bold = lines.find(line => line.str === "bold")

			// The neighbours stay, the new word starts where the old one did, on its baseline (lines are in PDF space, y up).
			expect(text).toContain("Hello ")
			expect(text).toContain(" new world")
			expect(text).not.toContain("brave")
			expect(text).toContain(SECOND)
			expect(bold?.x).toBeCloseTo(word.frame.origin[0], 0)
			expect(bold?.y).toBeCloseTo(842 - word.frame.origin[1], 0)

			result = await engine.client.call("undo", {})
			text = (await engine.client.call("text", { page: 0 })).lines.map(line => line.str).join("\n")
			expect(text).toContain(LINE)
			expect(result.state.canRedo).toBe(true)

			await engine.client.call("redo", {})
			lines = (await engine.client.call("text", { page: 0 })).lines
			expect(lines.map(line => line.str)).toContain("bold")
			expect(lines.map(line => line.str).join("\n")).not.toContain("brave")

			const saved = await saveVersion(engine.client, bytes.length, true)
			const read = await pageText(saved)

			expect(read).toContain("Hello")
			expect(read).toContain("bold")
			expect(read).toContain("new world")
			expect(read).toContain(SECOND)
			expect(read).not.toContain("brave")
		},
		TIMEOUT
	)

	it(
		"refuses a replacement that would take a neighbour with it, leaving nothing to undo",
		async () => {
			const bytes = save(makeDocument({ pages: [{ content: "BT /F1 12 Tf 72 722 Td [(A) 580 (B) ( tail)] TJ ET" }] }))
			const engine = startEngine(bytes)

			await engine.open()

			const hit = await engine.client.call("textHit", { page: 0, point: [80, 842 - 722 - 4] })

			if (hit.kind !== "target") throw new Error("no text under the point")

			const a = hit.target.chars.filter(char => char.c === "A")
			const failure = await failureOf(
				engine.client.call("dispatch", { command: "textEdit.replace", args: { page: 0, chars: a, overlay: null } })
			)

			expect(failure.failure).toBe("notAllowed")
			expect(failure.message).toBe(TEXT_EDIT_UNSAFE)
			expect(await engine.client.call("state", {})).toMatchObject({ dirty: false, canUndo: false })
		},
		TIMEOUT
	)

	it(
		"previews a block without its text, leaving the document and its history as they were",
		async () => {
			const bytes = save(makeDocument({ pages: [{ content: LATIN_CONTENT }] }))
			const engine = startEngine(bytes)

			await engine.open()

			const hit = await engine.client.call("textHit", { page: 0, point: LINE_POINT, unit: "line" })

			if (hit.kind !== "target") throw new Error("no text under the point")

			const before = await engine.client.call("state", {})
			const text = (await engine.client.call("text", { page: 0 })).lines.map(line => line.str).join("\n")
			const preview = await engine.client.call("textPreview", { page: 0, chars: hit.target.chars, rect: hit.target.bounds, scale: 2 })

			if (preview.status !== "clean") throw new Error(`no preview: ${preview.status}`)

			const [x0, y0] = hit.target.bounds

			expect(preview.scale).toBe(2)
			expect(preview.tile[0]).toBe(Math.floor((x0 - 2) * 2))
			expect(preview.tile[1]).toBe(Math.floor((y0 - 2) * 2))

			// Only the page's white is left where the line was.
			const { rgba } = preview.bitmap as unknown as { readonly rgba: Uint8ClampedArray }

			expect(rgba.length).toBe(preview.bitmap.width * preview.bitmap.height * 4)
			expect(Math.min(...rgba)).toBe(255)

			expect(await engine.client.call("state", {})).toEqual(before)
			expect((await engine.client.call("text", { page: 0 })).lines.map(line => line.str).join("\n")).toBe(text)

			// Done afterwards is one step, undone back to the original.
			await engine.client.call("dispatch", { command: "textEdit.replace", args: { page: 0, chars: hit.target.chars, overlay: null } })
			expect(await engine.client.call("state", {})).toMatchObject({ canUndo: true, undoLabel: "textEdit.replace" })
			await engine.client.call("undo", {})
			expect((await engine.client.call("text", { page: 0 })).lines.map(line => line.str).join("\n")).toBe(text)
			expect(await engine.client.call("state", {})).toMatchObject({ canUndo: false, canRedo: true })
		},
		TIMEOUT
	)

	it(
		"previews an unsafe block as unsafe, and draws nothing while a gesture is open",
		async () => {
			const bytes = save(makeDocument({ pages: [{ content: "BT /F1 12 Tf 72 722 Td [(A) 580 (B) ( tail)] TJ ET" }] }))
			const engine = startEngine(bytes)

			await engine.open()

			const hit = await engine.client.call("textHit", { page: 0, point: [80, 842 - 722 - 4] })

			if (hit.kind !== "target") throw new Error("no text under the point")

			const a = hit.target.chars.filter(char => char.c === "A")
			const rect = hit.target.bounds

			expect(await engine.client.call("textPreview", { page: 0, chars: a, rect, scale: 1 })).toEqual({ status: "unsafe" })
			expect(await engine.client.call("state", {})).toMatchObject({ dirty: false, canUndo: false })

			await engine.client.call("dispatch", {
				command: "annotations.ink",
				args: {
					page: 0,
					author: "Tester",
					strokes: [
						[
							[100, 300],
							[150, 320]
						]
					],
					color: [1, 0, 0],
					width: 2
				},
				op: { id: "stroke", final: false }
			})

			const open = await engine.client.call("state", {})

			expect(await engine.client.call("textPreview", { page: 0, chars: hit.target.chars, rect, scale: 1 })).toEqual({
				status: "busy"
			})
			expect(await engine.client.call("state", {})).toEqual(open)
			expect((await failureOf(engine.client.call("textPreview", { page: 0, chars: [], rect, scale: 1 }))).failure).toBe("badRequest")
		},
		TIMEOUT
	)

	it(
		"adds text where there was none and refuses text drawn as shapes",
		async () => {
			const content = `${LATIN_CONTENT} 0 g 72 400 m 80 430 l 88 400 l h f 90 400 m 98 430 l 106 400 l h f`
			const bytes = save(makeDocument({ pages: [{ content }] }))
			const engine = startEngine(bytes)

			await engine.open()

			expect(await engine.client.call("textHit", { page: 0, point: [80, 842 - 410] })).toEqual({
				kind: "refused",
				reason: "cantEdit"
			})
			expect(await engine.client.call("textHit", { page: 0, point: [300, 600] })).toEqual({ kind: "none" })

			const overlay = await engine.client.call("textPrepare", {
				source: {
					frame: newTextFrame([300, 600], 14),
					size: 14,
					color: 0x112233,
					font: matchPdfFont({ name: "", bold: false, italic: false, serif: false, mono: false }),
					pageWidth: 595,
					pageHeight: 842
				},
				text: "Added note",
				style: {}
			})

			if (overlay === null) throw new Error("no overlay")

			await engine.client.call("dispatch", { command: "textEdit.add", args: { page: 0, overlay: overlay.bytes } })

			const saved = await saveVersion(engine.client, bytes.length)

			expect(await pageText(saved)).toContain("Added note")
			expect(mupdfFinds(saved, "Added note")).toBe(true)
		},
		TIMEOUT
	)

	it(
		"refuses malformed text commands",
		async () => {
			const engine = startEngine(save(makeDocument({ pages: [{ content: LATIN_CONTENT }] })))

			await engine.open()

			for (const args of [
				{ page: 0, chars: [], overlay: null },
				{ page: 0, chars: [{ c: "A", x: 1, y: 2, quad: [1, 2, 3] }], overlay: null },
				{ page: 0, chars: [{ c: "A", x: 1, y: 2, quad: [1, 2, 3, 4, 5, 6, 7, 8] }], overlay: "pdf" }
			]) {
				expect((await failureOf(engine.client.call("dispatch", { command: "textEdit.replace", args }))).failure).toBe("badRequest")
			}

			expect(
				(
					await failureOf(
						engine.client.call("dispatch", { command: "textEdit.add", args: { page: 9, overlay: new Uint8Array(4) } })
					)
				).failure
			).toBe("badRequest")
		},
		TIMEOUT
	)
})

describe("recognised text in the engine", () => {
	it(
		"finds the scanned pages, renders one for the recogniser and lays text over it as one step",
		async () => {
			const scan = scannedPdf({ lines: ["Searchable words here"], dpi: 150 })
			const merged = new mupdf.PDFDocument(scan.slice())

			// Page 2 is text: never a candidate.
			merged.graftPage(-1, textPage(["Plain text page"]), 0)

			const bytes = merged.saveToBuffer("compress").asUint8Array().slice()

			merged.destroy()

			const engine = startEngine(bytes)

			await engine.open()

			expect(await engine.client.call("ocrScan", {})).toEqual({ scanned: [0], pageCount: 2 })

			const rendered = await engine.client.call("ocrRender", { page: 0 })

			expect(rendered.pixels.length).toBeGreaterThanOrEqual(rendered.stride * rendered.height)
			expect(rendered.dpi).toBeGreaterThanOrEqual(150)
			await engine.client.call("ocrFlush", {})

			// A recogniser's page stands in: a text page of the page's size laid over it unscaled.
			const overlay = textPage(["Recognised overlay"]).saveToBuffer("").asUint8Array().slice()
			const result = await engine.client.call("dispatch", {
				command: "ocr.applyPage",
				args: { page: 0, pdf: overlay, matrix: [1, 0, 0, 1, 0, 0] }
			})

			expect(result.pages).toEqual([0])
			expect(result.state.changes).toContain("content")
			expect((await engine.client.call("text", { page: 0 })).lines.map(line => line.str).join(" ")).toContain("Recognised overlay")

			await engine.client.call("undo", {})
			expect((await engine.client.call("text", { page: 0 })).lines.map(line => line.str).join(" ")).not.toContain("Recognised")
			await engine.client.call("redo", {})

			const saved = await saveVersion(engine.client, bytes.length)

			expect(await pageText(saved)).toContain("Recognised overlay")
			expect(mupdfFinds(saved, "Recognised")).toBe(true)
			expect(
				(
					await failureOf(
						engine.client.call("dispatch", {
							command: "ocr.applyPage",
							args: { page: 0, pdf: overlay, matrix: [0, 0, 0, 0, 0, 0] }
						})
					)
				).failure
			).toBe("badRequest")
		},
		TIMEOUT
	)
})

describe("scanning for text recognition in runs", () => {
	it(
		"answers only a run's candidates, refuses runs out of range and adds up to the whole scan",
		async () => {
			const scan = new mupdf.PDFDocument(scannedPdf({ lines: ["Searchable words here"], dpi: 150 }))
			const merged = new mupdf.PDFDocument()

			// Scanned, text, scanned, scanned, text.
			for (const source of [scan, textPage(["One"]), scan, scan, textPage(["Two"])]) merged.graftPage(-1, source, 0)

			const bytes = merged.saveToBuffer("compress").asUint8Array().slice()

			merged.destroy()
			scan.destroy()

			const engine = startEngine(bytes)

			await engine.open()

			const whole = await engine.client.call("ocrScan", {})

			expect(whole).toEqual({ scanned: [0, 2, 3], pageCount: 5 })
			expect(await engine.client.call("ocrScan", { from: 1, count: 2 })).toEqual({ scanned: [2], pageCount: 5 })

			const runs: number[] = []

			for (let from = 0; from < whole.pageCount; from += 2) {
				runs.push(...(await engine.client.call("ocrScan", { from, count: 2 })).scanned)
			}

			expect(runs).toEqual(whole.scanned)
			expect(await engine.client.call("ocrScan", { from: 5, count: 2 })).toEqual({ scanned: [], pageCount: 5 })

			for (const args of [{ from: -1 }, { from: 6 }, { from: 0.5 }, { from: 0, count: 0 }, { from: 0, count: 1.5 }]) {
				expect((await failureOf(engine.client.call("ocrScan", args))).failure).toBe("badRequest")
			}
		},
		TIMEOUT
	)
})

// Answers the engine's digests with the CMS, as the page relays them to the signer worker.
function signerPort(identity: PdfSigningIdentity): PdfSignPort {
	const channel = new MessageChannel()

	channel.port2.on("message", (message: { digest: Uint8Array }) => {
		void buildPdfCms(identity, message.digest, signingSubtle).then(
			cms => {
				channel.port2.postMessage({ cms })
			},
			(error: unknown) => {
				channel.port2.postMessage({ error: String(error) })
			}
		)
	})

	return channel.port1 as unknown as PdfSignPort
}

function fieldArgs(identity: PdfSigningIdentity, page: number, rect: readonly [number, number, number, number]): PdfSignFieldArgs {
	return {
		placement: { kind: "rect", page, rect: [...rect] },
		visual: null,
		lines: ["Signed by Fixture", "2026-11-14"],
		name: "Fixture Signer",
		reason: "Approval",
		location: null,
		time: Date.UTC(2026, 10, 14, 12),
		certify: null,
		capacity: cmsCapacity(identity)
	}
}

async function signSave(client: PdfEngineClient, identity: PdfSigningIdentity, size: number) {
	const signer = signerPort(identity)
	const begun = await client.call("signBegin", { inputBytes: size, memory: PDF_DESKTOP_MEMORY, digest: identity.scheme.digest, signer }, [
		signer
	])

	if (begun.status !== "written") throw new Error("not signed")

	const { uploaded, bytes } = await upload(client)

	expect(uploaded).toBe(true)
	expect(bytes.length).toBe(begun.size)

	return { begun, bytes }
}

describe("signing with a certificate in the engine", () => {
	it.each(["rsa2048", "p256", "legacy-3des"])(
		"signs a placed signature as the save's last step (%s), and the editor then checks it unchanged",
		async name => {
			const identity = await loadIdentity(name)
			const bytes = makePdf({ pages: 1 })
			const engine = startEngine(bytes)

			await engine.open()
			await engine.client.call("dispatch", { command: "sign.addField", args: fieldArgs(identity, 0, [320, 100, 520, 160]) })

			// A plain save never writes the unsigned placeholder.
			expect(
				(
					await failureOf(
						engine.client.call("saveBegin", {
							inputBytes: bytes.length,
							memory: PDF_DESKTOP_MEMORY,
							invalidateConfirmed: false
						})
					)
				).failure
			).toBe("badRequest")

			const { begun, bytes: signed } = await signSave(engine.client, identity, bytes.length)

			expect(begun.versions).toBe(2)

			const report = await verifySigned(signed)

			expect(report.signatures.map(signature => signature.state)).toEqual(["unchanged"])

			const ended = await engine.client.call("saveEnd", { outcome: "saved", next: "adopt" })

			expect(ended.history).toBe("reset")
			expect(ended.state.signatures.fields).toEqual([begun.field])
			expect(ended.state.dirty).toBe(false)

			// The editor checks the file it now holds, with pdf.js's view of its fields.
			const checked = await engine.client.call("verifySignatures", {
				fields: pdfSignatureFields([{ fieldName: begun.field, byteRange: begun.byteRange }])
			})

			expect(checked.signatures.map(signature => signature.state)).toEqual(["unchanged"])
		},
		TIMEOUT
	)

	it(
		"signs a second time, keeping the first signature as changed with allowed changes",
		async () => {
			const identity = await loadIdentity("rsa2048")
			const bytes = makePdf({ pages: 1 })
			const engine = startEngine(bytes)

			await engine.open()
			await engine.client.call("dispatch", { command: "sign.addField", args: fieldArgs(identity, 0, [320, 100, 520, 160]) })

			const first = await signSave(engine.client, identity, bytes.length)

			await engine.client.call("saveEnd", { outcome: "saved", next: "adopt" })
			await engine.client.call("dispatch", { command: "sign.addField", args: fieldArgs(identity, 0, [320, 200, 520, 260]) })

			const second = await signSave(engine.client, identity, first.bytes.length)

			expect(second.bytes.subarray(0, first.bytes.length)).toEqual(first.bytes)

			const report = await verifySigned(second.bytes)

			expect(report.signatures.map(signature => signature.state)).toEqual(["changed", "unchanged"])
			expect(report.signatures[0]?.changes?.allowed).toBe(true)
		},
		TIMEOUT
	)

	it(
		"rewrites an unsigned document's other changes into the signed file, and drops a signature it did not keep",
		async () => {
			const identity = await loadIdentity("p256")
			const bytes = makeFormPdf()
			const engine = startEngine(bytes)

			await engine.open()

			const widgets = await engine.client.call("widgets", { pages: [0] })
			const name = widgets[0]?.widgets.find(widget => widget.field === "name")

			if (name === undefined) throw new Error("no field")

			await engine.client.call("dispatch", {
				command: "forms.setField",
				args: { page: 0, widget: name.id, value: { kind: "text", text: "Ada" } }
			})
			await engine.client.call("dispatch", { command: "sign.addField", args: fieldArgs(identity, 0, [320, 100, 520, 160]) })

			// Not kept: the upload failed. The signature goes, the field's value stays.
			await signSave(engine.client, identity, bytes.length)
			await engine.client.call("saveEnd", { outcome: "failed", next: "continue" })

			const discarded = await engine.client.call("signDiscard", {})

			expect(discarded.state).toMatchObject({ dirty: true, canRedo: false, undoLabel: "forms.setField" })

			// Placed again and kept: one file with the rewrite and the signature's revision.
			await engine.client.call("dispatch", { command: "sign.addField", args: fieldArgs(identity, 0, [320, 100, 520, 160]) })

			const { begun, bytes: signed } = await signSave(engine.client, identity, bytes.length)

			expect(begun.versions).toBe(2)
			expect((await verifySigned(signed)).signatures.map(signature => signature.state)).toEqual(["unchanged"])

			const values = await pdfjsValues(signed)

			expect(values["name"]).toBe("Ada")
		},
		TIMEOUT
	)

	it("signs a rewrite it cannot pack into object streams, its objects on their own", async () => {
		const identity = await loadIdentity("p256")
		const source = makeFormPdf()
		const { call, open } = localEdit(source)
		const name = (await call("widgets", { pages: [0] }))[0]?.widgets.find(widget => widget.field === "name")

		await call("dispatch", {
			command: "forms.setField",
			args: { page: 0, widget: name?.id, value: { kind: "text", text: "Ada" } }
		})
		await call("dispatch", { command: "sign.addField", args: fieldArgs(identity, 0, [320, 100, 520, 160]) })

		const writes = vi.spyOn(mupdf.PDFDocument.prototype, "saveToBuffer").mockImplementationOnce(() => {
			throw new Error("cannot find object in xref (28 0 R)")
		})
		const begun = await call("signBegin", {
			inputBytes: source.length,
			memory: PDF_DESKTOP_MEMORY,
			digest: identity.scheme.digest,
			signer: signerPort(identity)
		})

		// The rewrite, twice, then the signature's revision.
		expect(writes.mock.calls).toMatchObject([[{ objstms: "yes" }], [{ objstms: "no" }], ["incremental"]])
		expect(begun).toMatchObject({ status: "written", versions: 2 })

		const signed = open()?.edit?.output?.buffer.asUint8Array().slice() ?? new Uint8Array()

		expect((await verifySigned(signed)).signatures.map(signature => signature.state)).toEqual(["unchanged"])
		expect((await pdfjsValues(signed))["name"]).toBe("Ada")
		await call("close", {})
	})

	it(
		"goes on with a signed document after a signing save it did not keep",
		async () => {
			const identity = await loadIdentity("p256")
			const source = signedFixture("approval-rsa.pdf")
			const engine = startEngine(source)

			await engine.open()

			const widgets = async () => (await engine.client.call("widgets", { pages: [0] }))[0]?.widgets ?? []
			const fields = await widgets()
			const save = async (outcome: "saved" | "failed"): Promise<Uint8Array> => {
				const begun = await engine.client.call("saveBegin", {
					inputBytes: source.length,
					memory: PDF_DESKTOP_MEMORY,
					invalidateConfirmed: false
				})

				if (begun.status !== "written") throw new Error("refused")

				const check = await verifier(engine.client, begun.size)

				expect(await check.call("checkSaved", { pageCount: 1, versions: begun.versions, encryption: "None" })).toEqual({ ok: true })
				check.terminate()

				const { bytes } = await upload(engine.client)

				await engine.client.call("saveEnd", { outcome, next: "continue" })

				return bytes
			}

			await engine.client.call("dispatch", {
				command: "forms.setField",
				args: {
					page: 0,
					widget: fields.find(widget => widget.type === "text")?.id,
					value: { kind: "text", text: "Ada" }
				}
			})

			// A dropped save first: the signature is appended to what it wrote.
			const unsaved = await save("failed")

			await engine.client.call("dispatch", { command: "sign.addField", args: fieldArgs(identity, 0, [320, 100, 520, 160]) })

			const { bytes: signed } = await signSave(engine.client, identity, source.length)

			expect(signed.subarray(0, unsaved.length)).toEqual(unsaved)
			expect((await verifySigned(signed)).signatures.map(signature => signature.state)).toEqual(["changed", "unchanged"])
			await engine.client.call("saveEnd", { outcome: "failed", next: "continue" })

			const discarded = await engine.client.call("signDiscard", { pages: [0] })

			expect(discarded).toMatchObject({ pages: [0], state: { dirty: true, canRedo: false, undoLabel: "forms.setField" } })
			// The shown page's widgets, the placed one gone.
			expect(discarded.widgets.map(entry => [entry.page, entry.widgets.length])).toEqual([[0, fields.length]])

			const saved = await save("saved")

			expect(saved.subarray(0, source.length)).toEqual(source)
			expect(Object.values(await pdfjsValues(saved))).toContain("Ada")
			expect((await verifySigned(saved)).signatures.map(signature => [signature.state, signature.changes?.allowed])).toEqual([
				["changed", true]
			])
		},
		TIMEOUT
	)

	it(
		"refuses to sign over new protection or a redaction not saved yet, which a plain Save writes and checks",
		async () => {
			const identity = await loadIdentity("p256")

			for (const pending of ["protection", "redaction"] as const) {
				const bytes = makePdf({ pages: 2 })
				const engine = startEngine(bytes)

				await engine.open()

				if (pending === "protection") {
					await engine.client.call("securitySet", { choice: { kind: "open", password: "secret" } })
				} else {
					await engine.client.call("dispatch", { command: "redact.markArea", args: { page: 1, rect: [60, 60, 500, 140] } })
					const applied = await engine.client.call("dispatch", {
						command: "redact.apply",
						args: { page: 1, removeAnnotations: false, terms: [], sanitize: false }
					})

					expect(applied.state.redacting).toBe(true)
				}

				await engine.client.call("dispatch", { command: "sign.addField", args: fieldArgs(identity, 0, [320, 100, 520, 160]) })

				const signer = signerPort(identity)
				const refusal = await failureOf(
					engine.client.call(
						"signBegin",
						{ inputBytes: bytes.length, memory: PDF_DESKTOP_MEMORY, digest: identity.scheme.digest, signer },
						[signer]
					)
				)

				expect(refusal).toMatchObject({ failure: "notAllowed", message: "saveFirst" })
			}
		},
		TIMEOUT
	)

	it(
		"signs on what the last save wrote, not on the file the document went on reading after it",
		async () => {
			const identity = await loadIdentity("p256")
			const bytes = makePdf({ pages: 2 })
			const engine = startEngine(bytes)

			await engine.open()
			await engine.client.call("dispatch", { command: "pages.delete", args: { pages: [1] } })

			// A rewrite kept as a version, the document going on on the file it opened (its history kept).
			const saved = await saveVersion(engine.client, bytes.length, true)

			await engine.client.call("dispatch", { command: "sign.addField", args: fieldArgs(identity, 0, [320, 100, 520, 160]) })

			const { bytes: signed } = await signSave(engine.client, identity, saved.length)

			expect((await verifySigned(signed)).signatures.map(signature => signature.state)).toEqual(["unchanged"])

			// The revision the signature was appended to is the saved rewrite (one page), never the opened file.
			const text = new TextDecoder("latin1").decode(signed)
			const firstEnd = text.indexOf("%%EOF") + "%%EOF".length
			const first = new mupdf.PDFDocument(signed.slice(0, firstEnd))

			expect(first.countPages()).toBe(1)
			expect(new mupdf.PDFDocument(signed.slice()).countPages()).toBe(1)
			first.destroy()
		},
		TIMEOUT
	)
})

async function pdfjsValues(bytes: Uint8Array): Promise<Record<string, unknown>> {
	const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 })
	const document = await task.promise
	const annotations = (await (await document.getPage(1)).getAnnotations()) as { fieldName?: string; fieldValue?: unknown }[]
	const values: Record<string, unknown> = {}

	for (const annotation of annotations) if (annotation.fieldName !== undefined) values[annotation.fieldName] = annotation.fieldValue

	await task.destroy()

	return values
}
