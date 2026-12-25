import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { Paragraph, RunProps, ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { review } from "../dom/presentation/engine/review"
import { CORPUS_DIR } from "./corpusDir"
import { modelVsFile, reopened } from "./modelVsFile"
import { body, buildPptx, sp, xfrm } from "./pptxFixtures"
import { partsOf, text } from "./pptxWriteFixtures"

// A run whose link the app refuses to follow (a file, a program) is kept byte for byte; formatting part of it splits
// it, and both runs keep the link as PowerPoint does, so the deck saves.

const LINKED =
	'<a:p><a:r><a:rPr lang="en-GB"><a:hlinkClick r:id="rId7" action="ppaction://hlinkfile"/></a:rPr><a:t>Linked words</a:t></a:r></a:p>'

const ATTACHMENTS = join(CORPUS_DIR, "pptm", "poi__PPTWithAttachments.pptm")

function deck(): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes: sp(2, "TextBox 1", undefined, xfrm(100_000, 100_000, 3_000_000, 500_000), body(LINKED)),
				rels: [["rId7", "hyperlink", "file:///C:/notes.txt", "External"]]
			}
		]
	})
}

function linksOf(markup: Uint8Array | undefined): number {
	return text(markup).split('<a:hlinkClick r:id="rId7"/>').length - 1
}

describe("a run with a refused link, part of it formatted", () => {
	for (const at of ["end", "start", "middle"] as const)
		it(`bold at the ${at}: saved, both runs keep the link`, async () => {
			const d = await reopened(deck(), "pptx")
			const slide = d.session.deck.slides[0] as SlideRef

			await review(d.context, slide)

			const shape = (d.session.deck.nodes.get(slide) as SlideNode).shapes[0] as ShapeNode
			const paragraph = shape.text?.paragraphs[0] as Paragraph
			const run = paragraph.runs[0] as Extract<Paragraph["runs"][number], { kind: "r" }>
			const bold: RunProps = { ...run.rPr, b: true }
			const pieces =
				at === "end"
					? [
							{ ...run, text: "Linked " },
							{ ...run, text: "words", rPr: bold }
						]
					: at === "start"
						? [
								{ ...run, text: "Linked", rPr: bold },
								{ ...run, text: " words" }
							]
						: [
								{ ...run, text: "Li" },
								{ ...run, text: "nked", rPr: bold },
								{ ...run, text: " words" }
							]

			expect(run.rPr.hlinkClick?.kind).toBe("refused")
			expect(
				(
					await d.command({
						family: "text",
						kind: "setText",
						target: { slide, id: shape.id },
						body: { ...(shape.text as NonNullable<ShapeNode["text"]>), paragraphs: [{ ...paragraph, runs: pieces }] }
					})
				).ok
			).toBe(true)

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")
			expect(await modelVsFile(d, saved.bytes as Uint8Array, "pptx")).toBe("")

			const again = await reopened(saved.bytes as Uint8Array, "pptx")
			const ref = again.session.deck.slides[0] as SlideRef

			await review(again.context, ref)

			const runs = ((again.session.deck.nodes.get(ref) as SlideNode).shapes[0] as ShapeNode).text?.paragraphs[0]?.runs ?? []

			expect(runs.map(each => (each.kind === "r" ? each.rPr.hlinkClick : undefined))).toEqual(pieces.map(() => run.rPr.hlinkClick))
			expect((await again.save()).result.kind).toBe("unchanged")
		})

	// The words' run split in a table cell, by formatting, by a new paragraph, and by moving it to another cell; and a
	// copy of each, and of a text box.
	for (const target of ["file:///C:/notes.txt", "notes.docx", "tel:12345"])
		for (const how of ["bold", "paragraph", "moved", "box"] as const)
			it(`${target}: ${how}, saved and copied`, async () => {
				const cell = (paragraphs: string): string => `<a:tc><a:txBody>${body(paragraphs)}</a:txBody><a:tcPr/></a:tc>`
				const linked = LINKED.replace(' action="ppaction://hlinkfile"', "")
				const shapes =
					how === "box"
						? sp(2, "TextBox 1", undefined, xfrm(100_000, 100_000, 3_000_000, 500_000), body(linked))
						: '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="2" name="Table 1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
							'<p:xfrm><a:off x="100" y="200"/><a:ext cx="1000000" cy="400000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">' +
							`<a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="500000"/><a:gridCol w="500000"/></a:tblGrid><a:tr h="400000">${cell(linked)}${cell("<a:p/>")}</a:tr></a:tbl>` +
							"</a:graphicData></a:graphic></p:graphicFrame>"
				const d = await reopened(buildPptx({ slides: [{ shapes, rels: [["rId7", "hyperlink", target, "External"]] }] }), "pptx")
				const slide = d.session.deck.slides[0] as SlideRef

				await review(d.context, slide)

				const shape = (d.session.deck.nodes.get(slide) as SlideNode).shapes[0] as ShapeNode
				const cells = shape.frame?.kind === "table" ? (shape.frame.table.rows[0]?.cells ?? []) : []
				const seed = (how === "box" ? shape.text : cells[0]?.text) as NonNullable<ShapeNode["text"]>
				const paragraph = seed.paragraphs[0] as Paragraph
				const run = paragraph.runs[0] as Extract<Paragraph["runs"][number], { kind: "r" }>
				const first = { ...run, text: "Linked " }
				const rest = { ...run, text: "words", rPr: how === "paragraph" ? run.rPr : { ...run.rPr, b: true } }
				const set = async (col: number, paragraphs: Paragraph[]): Promise<void> => {
					expect(
						await d.command({
							family: "text",
							kind: "setText",
							target: { slide, id: shape.id, ...(how === "box" ? {} : { cell: { row: 0, col } }) },
							body: { ...seed, paragraphs }
						})
					).toMatchObject({ ok: true })
				}

				expect(run.rPr.hlinkClick?.kind).toBe("refused")

				if (how === "paragraph")
					await set(0, [
						{ ...paragraph, runs: [first] },
						{ pPr: {}, runs: [rest] }
					])
				else if (how === "moved") {
					await set(0, [{ ...paragraph, runs: [first] }])
					await set(1, [{ pPr: {}, runs: [rest] }])
				} else await set(0, [{ ...paragraph, runs: [first, rest] }])

				const made = await clip(d.context, { kind: "shapes", slide, shapes: [shape.id] })

				expect(made.ok && made.clip.kind === "shapes" ? linksOf(made.clip.shapes[0]?.raw) : made).toBe(2)

				const saved = await d.save()

				expect(saved.result.kind).toBe("written")
				expect(await modelVsFile(d, saved.bytes as Uint8Array, "pptx")).toBe("")
				expect(linksOf((await partsOf(saved.bytes as Uint8Array)).get("ppt/slides/slide1.xml"))).toBe(2)
			})

	it.skipIf(!existsSync(ATTACHMENTS))("a title of file links, its first run split: saved, the next save unchanged", async () => {
		const d = await reopened(new Uint8Array(readFileSync(ATTACHMENTS)), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const shape = (d.session.deck.nodes.get(slide) as SlideNode).shapes.find(each => each.id === 2050) as ShapeNode
		const text = shape.text as NonNullable<ShapeNode["text"]>
		const paragraph = text.paragraphs[0] as Paragraph
		const run = paragraph.runs[0] as Extract<Paragraph["runs"][number], { kind: "r" }>

		expect(run.rPr.hlinkClick?.kind).toBe("refused")
		expect(
			(
				await d.command({
					family: "text",
					kind: "setText",
					target: { slide, id: shape.id },
					body: {
						...text,
						paragraphs: [
							{
								...paragraph,
								runs: [
									{ ...run, text: run.text.slice(0, 3) },
									{ ...run, text: run.text.slice(3), rPr: { ...run.rPr, b: true } },
									...paragraph.runs.slice(1)
								]
							},
							...text.paragraphs.slice(1)
						]
					}
				})
			).ok
		).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expect(await modelVsFile(d, saved.bytes as Uint8Array, "pptx")).toBe("")
		expect((await d.save()).result.kind).toBe("unchanged")
	})
})
