import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { textAreaDiffers } from "../core/odp/write/meaning"
import { importSlidesOp } from "../core/presentation/edit/clip"
import { notesBody } from "../core/presentation/notes"
import type { SlideRef, TextBody } from "../core/presentation/model"
import { clipSlides } from "../dom/presentation/engine/clip"
import { review } from "../dom/presentation/engine/review"
import { modelVsFile, reopened } from "./modelVsFile"
import { DEFAULT_MASTER, odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"

// A page pasted from another ODP deck with its speaker notes: their text area (insets, anchor) is the one they had there,
// whatever this deck's notes style says, and notes that add nothing to that style name it alone.

type Drive = Awaited<ReturnType<typeof driveSession>>

const NOTES_STYLE = (padding: string): string =>
	`<style:style style:name="M-notes" style:family="presentation"><style:graphic-properties ${padding}/></style:style>`

function deck(name: string, padding: string, notes: string | undefined, style = ""): Uint8Array {
	const frame = `<draw:frame draw:name="Box" svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="2cm"><draw:text-box><text:p>${name}</text:p></draw:text-box></draw:frame>`

	return odpBytes({
		automatic: `<style:style style:name="pr1" style:family="presentation" style:parent-style-name="M-notes"><style:graphic-properties ${style}/></style:style>`,
		styles: NOTES_STYLE(padding),
		body: `<draw:page draw:name="${name}" draw:master-page-name="M">${frame}${
			notes === undefined
				? ""
				: `<presentation:notes><draw:page-thumbnail svg:x="3cm" svg:y="2cm" svg:width="14cm" svg:height="10cm" draw:page-number="1" presentation:class="page"/><draw:frame presentation:style-name="pr1" svg:x="2cm" svg:y="14cm" svg:width="17cm" svg:height="12cm" presentation:class="notes"><draw:text-box><text:p>${notes}</text:p></draw:text-box></draw:frame></presentation:notes>`
		}</draw:page>`
	})
}

async function reviewed(bytes: Uint8Array): Promise<Drive> {
	const d = await reopened(bytes, "odp")

	for (const slide of d.session.deck.slides) await review(d.context, slide)

	return d
}

const notesOf = (d: Drive, at: number) => {
	const slide = d.session.deck.nodes.get(d.session.deck.slides[at] as SlideRef)

	return slide?.notes === undefined ? undefined : notesBody(d.session.deck.nodes.get(slide.notes))?.text
}

const NARROW = 'fo:padding-left="0.25cm" fo:padding-top="0.1cm" fo:padding-right="0cm" fo:padding-bottom="0cm"'
const WIDE = 'fo:padding="0.4cm" draw:textarea-vertical-align="bottom"'

describe("speaker notes pasted with a page of another ODP deck", () => {
	for (const [what, own, theirs, style, derived] of [
		["of another text area", WIDE, NARROW, "", true],
		["of a text area of their own", WIDE, WIDE, 'fo:padding="0cm" draw:textarea-vertical-align="middle"', true],
		["of the text area this deck gives its own", NARROW, NARROW, "", false]
	] as const)
		it(`${what}: saved as shown, undone and redone across saves`, { timeout: 60_000 }, async () => {
			const source = await reviewed(deck("Theirs", theirs, "Say this", style))
			const d = await reviewed(deck("Ours", own, undefined))
			const clip = await clipSlides(source.context, [source.session.deck.slides[0] as SlideRef])

			if (!clip.ok) throw new Error(clip.refusal)

			const op = importSlidesOp(clip.slides, d.session.deck.slides, 0, clip.designs)

			if (typeof op === "string") throw new Error(op)

			expect(await d.command(op)).toMatchObject({ ok: true })

			const save = async (): Promise<Uint8Array> => {
				const saved = await d.save()

				expect(saved.result).toMatchObject({ kind: "written" })
				expect(await modelVsFile(d, saved.bytes as Uint8Array, "odp")).toBe("")

				return saved.bytes as Uint8Array
			}
			const pasted = async (bytes: Uint8Array): Promise<void> => {
				const read = notesOf(await reviewed(bytes), 1)

				expect(textAreaDiffers(notesOf(source, 0)?.bodyPr as TextBody["bodyPr"], read?.bodyPr as TextBody["bodyPr"])).toBe(false)
				expect(read?.paragraphs.map(paragraph => paragraph.runs)).toEqual([[expect.objectContaining({ text: "Say this" })]])

				const xml = strFromU8(unzipSync(bytes)["content.xml"] ?? new Uint8Array(0))

				expect(/<draw:frame presentation:style-name="M-notes"[^>]* presentation:class="notes"/u.test(xml)).toBe(!derived)
			}

			await pasted(await save())
			expect(await d.undo()).toMatchObject({ ok: true })
			expect((await reviewed(await save())).session.deck.slides).toHaveLength(1)
			expect(await d.redo()).toMatchObject({ ok: true })
			await pasted(await save())
		})

	// LibreOffice writes a master name with a space as an encoded style:name beside its display name, and the page and the
	// notes style ("<style:name>-notes") name the former.
	for (const [what, theirs] of [
		["the first master's", NARROW],
		["its own master's", WIDE],
		["neither's", 'fo:padding="0.7cm" draw:textarea-vertical-align="middle"']
	] as const)
		it(`beside a page whose master has a display name, their text area ${what}: saved as shown`, { timeout: 60_000 }, async () => {
			const source = await reviewed(deck("Theirs", theirs, "Say this"))
			const d = await reviewed(
				odpBytes({
					styles: NOTES_STYLE(NARROW) + NOTES_STYLE(WIDE).replace("M-notes", "My_20_Master-notes"),
					masters:
						DEFAULT_MASTER +
						DEFAULT_MASTER.replace('style:name="M"', 'style:name="My_20_Master" style:display-name="My Master"'),
					body: '<draw:page draw:name="First" draw:master-page-name="M"/><draw:page draw:name="Second" draw:master-page-name="My_20_Master"/>'
				})
			)
			const clip = await clipSlides(source.context, [source.session.deck.slides[0] as SlideRef])

			if (!clip.ok) throw new Error(clip.refusal)

			const op = importSlidesOp(clip.slides, d.session.deck.slides, 1, clip.designs)

			if (typeof op === "string") throw new Error(op)

			expect(await d.command(op)).toMatchObject({ ok: true })

			const saved = await d.save()
			const bytes = saved.bytes as Uint8Array

			expect(saved.result).toMatchObject({ kind: "written" })
			expect(await modelVsFile(d, bytes, "odp")).toBe("")
			expect(strFromU8(unzipSync(bytes)["content.xml"] ?? new Uint8Array(0)).match(/draw:master-page-name="[^"]*"/gu)?.[2]).toBe(
				'draw:master-page-name="My_20_Master"'
			)
			expect(
				textAreaDiffers(
					notesOf(source, 0)?.bodyPr as TextBody["bodyPr"],
					notesOf(await reviewed(bytes), 2)?.bodyPr as TextBody["bodyPr"]
				)
			).toBe(false)
		})
})
