import { describe, expect, it } from "vitest"
import { heldOdpMedia } from "../core/odp/write/save"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { review } from "../dom/presentation/engine/review"
import { odpBytes } from "./odpFixtures"
import { entriesOf, text } from "./odpWriteFixtures"
import { driveSession } from "./odpWriteDrive"
import { png } from "./presentationObjectsFixtures"

// A picture or object deleted and saved, put back by an undo, then another edit made: the undone step is gone from
// the history, and the bytes the save let go of are still written back with what the deck shows.

type Drive = Awaited<ReturnType<typeof driveSession>>

const BOX = 'svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="2cm"'
const frame = (name: string): string =>
	`<draw:frame draw:name="${name}" ${BOX}><draw:text-box><text:p>${name}</text:p></draw:text-box></draw:frame>`
const PICTURE = `<draw:frame draw:name="Gone" ${BOX}><draw:image xlink:href="Pictures/a.png" xlink:type="simple"/></draw:frame>`
const OBJECT = `<draw:frame draw:name="Gone" ${BOX}><draw:object xlink:href="./Object 1" xlink:type="simple"/><draw:image xlink:href="./ObjectReplacements/Object 1" xlink:type="simple"/></draw:frame>`
const OBJECT_TYPE = "application/vnd.oasis.opendocument.spreadsheet"
const SHEET =
	'<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"><office:body><office:spreadsheet/></office:body></office:document-content>'

const PICTURE_ENTRIES = ["Pictures/a.png"]
const OBJECT_ENTRIES = ["Object 1/content.xml", "ObjectReplacements/Object 1"]

async function open(markup: string): Promise<Drive> {
	const d = await driveSession(
		odpBytes({
			body:
				`<draw:page draw:name="One" draw:master-page-name="M">${frame("A")}${markup}</draw:page>` +
				`<draw:page draw:name="Two" draw:master-page-name="M">${frame("B")}</draw:page>`,
			extra:
				markup === PICTURE
					? [{ name: "Pictures/a.png", data: png(20, 10), mediaType: "image/png" }]
					: [
							{ name: "Object 1/content.xml", data: new TextEncoder().encode(SHEET), mediaType: "text/xml" },
							{ name: "ObjectReplacements/Object 1", data: png(20, 10), mediaType: "image/png" }
						],
			...(markup === PICTURE
				? {}
				: { manifestEntries: `<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="${OBJECT_TYPE}"/>` })
		}),
		"odp"
	)

	for (const slide of d.session.deck.slides) await review(d.context, slide)

	return d
}

async function nudge(d: Drive, index: number): Promise<void> {
	const slide = d.session.deck.slides[index] as SlideRef
	const shape = (d.session.deck.nodes.get(slide) as SlideNode).shapes[0] as ShapeNode
	const xfrm = shape.xfrm as Xfrm

	expect(
		(await d.command({ family: "shape", kind: "setXfrm", target: { slide, id: shape.id }, xfrm: { ...xfrm, x: xfrm.x + 36_000 } })).ok
	).toBe(true)
}

async function remove(d: Drive, what: "shape" | "slide"): Promise<void> {
	const slide = d.session.deck.slides[0] as SlideRef
	const shape = (d.session.deck.nodes.get(slide) as SlideNode).shapes.find(each => each.name === "Gone") as ShapeNode

	expect(
		(
			await d.command(
				what === "shape"
					? { family: "shape", kind: "delete", slide, shapes: [shape.id] }
					: { family: "slide", kind: "delete", slides: [slide] }
			)
		).ok
	).toBe(true)
}

async function expectEntries(bytes: Uint8Array | undefined, names: readonly string[], held: boolean): Promise<void> {
	const entries = await entriesOf(bytes ?? new Uint8Array(0))
	const manifest = text(entries.get("META-INF/manifest.xml"))

	for (const name of names) {
		expect(entries.has(name), name).toBe(held)
		expect(manifest.includes(`manifest:full-path="${name}"`), name).toBe(held)
	}
}

describe("a deleted picture or object put back by an undo, then another edit", () => {
	for (const [kind, markup, names] of [
		["picture", PICTURE, PICTURE_ENTRIES],
		["object", OBJECT, OBJECT_ENTRIES]
	] as const)
		for (const what of ["shape", "slide"] as const)
			for (const during of [false, true])
				it(`${kind}, its ${what} deleted, undone ${during ? "while" : "after"} the save uploads`, async () => {
					const d = await open(markup)

					await remove(d, what)

					if (during) {
						const release = d.drive.hold()
						const saving = d.begin()

						await new Promise(resolve => setTimeout(resolve, 50))
						expect((await d.undo()).ok).toBe(true)
						release()

						const first = await saving

						await expectEntries(first.bytes, names, false)
						await first.commit()
					} else {
						await expectEntries((await d.save()).bytes, names, false)
						expect((await d.undo()).ok).toBe(true)
					}

					await nudge(d, 1)

					const saved = await d.save()

					expect(saved.result.kind).toBe("written")
					await expectEntries(saved.bytes, names, true)

					// It saves on, the entries now the package's.
					await nudge(d, 1)

					const next = await d.save()

					expect(next.result.kind).toBe("written")
					await expectEntries(next.bytes, names, true)
					// The package has them and no step names them: their bytes are not held twice.
					expect(heldOdpMedia(d.session.deck, names[0] ?? "")).toBeUndefined()
				})

	it("lets the bytes go once neither the deck nor a step names them", async () => {
		const d = await open(PICTURE)

		await remove(d, "shape")
		await d.save()
		expect(heldOdpMedia(d.session.deck, "Pictures/a.png")).toBeDefined()
		expect((await d.undo()).ok).toBe(true)
		await nudge(d, 1)
		await remove(d, "shape")
		// The deck no longer shows it; the step that deleted it again does.
		await d.save()
		expect(heldOdpMedia(d.session.deck, "Pictures/a.png")).toBeDefined()
		expect((await d.undo()).ok).toBe(true)
		expect((await d.undo()).ok).toBe(true)
		await nudge(d, 1)

		const slide = d.session.deck.slides[0] as SlideRef

		expect((d.session.deck.nodes.get(slide) as SlideNode).shapes.some(shape => shape.name === "Gone")).toBe(true)
		expect((await d.save()).result.kind).toBe("written")
	})
})
