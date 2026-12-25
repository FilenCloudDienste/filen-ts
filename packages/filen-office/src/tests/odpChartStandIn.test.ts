import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { SlideRef } from "../core/presentation/model"
import { viewCapability } from "../dom/presentation/engine/view"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { png } from "./presentationObjectsFixtures"

// A copied chart slide's frame names an object of its own beside the original's stand-in picture: the picture goes with
// the last frame naming it, not with the original's object.

type Drive = Awaited<ReturnType<typeof driveSession>>

const CHART =
	'<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"><office:body><office:chart><chart:chart svg:width="8cm" svg:height="4cm" chart:class="chart:bar"><chart:plot-area/></chart:chart></office:chart></office:body></office:document-content>'
const FRAME =
	'<draw:frame draw:name="C" svg:x="1cm" svg:y="1cm" svg:width="8cm" svg:height="4cm"><draw:object xlink:href="./Object 1" xlink:type="simple"/><draw:image xlink:href="./ObjectReplacements/Object 1" xlink:type="simple"/></draw:frame>'
const page = (name: string, shapes: string): string => `<draw:page draw:name="${name}" draw:master-page-name="M">${shapes}</draw:page>`

async function open(): Promise<Drive> {
	const d = await driveSession(
		odpBytes({
			body: page("One", FRAME) + page("Two", '<draw:rect draw:name="Box" svg:x="1cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"/>'),
			manifestEntries:
				'<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="application/vnd.oasis.opendocument.chart"/>',
			extra: [
				{ name: "Object 1/content.xml", data: new TextEncoder().encode(CHART), mediaType: "text/xml" },
				{ name: "ObjectReplacements/Object 1", data: png(20, 10), mediaType: "image/png" }
			]
		}),
		"odp"
	)

	await viewCapability.render(d.context, d.session.deck.slides)

	return d
}

// Saves; the objects and stand-ins of the file, each named by its pages, in the package and in the manifest.
async function saved(d: Drive): Promise<{ readonly objects: number; readonly standIns: number }> {
	const { result, bytes } = await d.save()

	expect(result).toMatchObject({ kind: "written" })

	const entries = unzipSync(bytes ?? new Uint8Array())
	const content = strFromU8(entries["content.xml"] as Uint8Array)
	const manifest = strFromU8(entries["META-INF/manifest.xml"] as Uint8Array)
	const named = (pattern: RegExp): string[] => [...new Set([...content.matchAll(pattern)].map(match => match[1] ?? ""))].sort()
	const objects = named(/xlink:href="\.\/(Object \d+)"/gu)
	const standIns = named(/xlink:href="\.\/(ObjectReplacements\/[^"]+)"/gu)

	expect(Object.keys(entries).filter(name => /^Object \d+\/content\.xml$/u.test(name))).toHaveLength(objects.length)
	for (const name of objects) expect(entries[`${name}/content.xml`], name).toBeDefined()
	expect(Object.keys(entries).filter(name => name.startsWith("ObjectReplacements/"))).toEqual(standIns)
	expect([...manifest.matchAll(/full-path="(ObjectReplacements\/[^"]+)"/gu)].map(match => match[1])).toEqual(standIns)

	return { objects: objects.length, standIns: standIns.length }
}

const remove = async (d: Drive, slide: SlideRef): Promise<void> =>
	expect(await d.command({ family: "slide", kind: "delete", slides: [slide] })).toMatchObject({ ok: true })

describe("odp: a chart's stand-in picture its copy names too", () => {
	it("stays while the copy does, and comes back with either", async () => {
		const d = await open()
		const one = d.session.deck.slides[0] as SlideRef

		expect(await d.command({ family: "slide", kind: "duplicate", slide: one })).toMatchObject({ ok: true })
		expect(await saved(d)).toEqual({ objects: 2, standIns: 1 })

		const copy = d.session.deck.slides[1] as SlideRef

		await remove(d, one)
		expect(await saved(d)).toEqual({ objects: 1, standIns: 1 })
		await remove(d, copy)
		expect(await saved(d)).toEqual({ objects: 0, standIns: 0 })
		await d.undo()
		expect(await saved(d)).toEqual({ objects: 1, standIns: 1 })
		await d.undo()
		expect(await saved(d)).toEqual({ objects: 2, standIns: 1 })
	})

	it("comes back with the copy alone, both deleted before a save", async () => {
		const d = await open()
		const one = d.session.deck.slides[0] as SlideRef

		expect(await d.command({ family: "slide", kind: "duplicate", slide: one })).toMatchObject({ ok: true })
		expect(await saved(d)).toEqual({ objects: 2, standIns: 1 })

		const copy = d.session.deck.slides[1] as SlideRef

		await remove(d, one)
		await remove(d, copy)
		expect(await saved(d)).toEqual({ objects: 0, standIns: 0 })
		await d.undo()
		expect(await saved(d)).toEqual({ objects: 1, standIns: 1 })
	})

	it("goes with a chart of its own, and comes back with it", async () => {
		const d = await open()

		await remove(d, d.session.deck.slides[0] as SlideRef)
		expect(await saved(d)).toEqual({ objects: 0, standIns: 0 })
		await d.undo()
		expect(await saved(d)).toEqual({ objects: 1, standIns: 1 })
	})
})
