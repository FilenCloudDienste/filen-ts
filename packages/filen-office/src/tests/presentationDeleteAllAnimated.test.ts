import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp } from "./pptxFixtures"

// Deleting every animated shape of a slide takes its whole timing with it, and the mc:AlternateContent it sat in
// (MS-PPTX §2.2.2): an undo after a save took both out of the file writes them back.

const P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"
const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"

// An Appear (effect 5) on shape 5, `bounce` on its behaviour in the p14 Choice; `more`: click pars after its own.
function timing(bounce: string, more = ""): string {
	return (
		'<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>' +
		'<p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>' +
		`${click(3, 5, bounce)}${more}` +
		'</p:childTnLst></p:cTn><p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst><p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst></p:seq>' +
		"</p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>"
	)
}

// A click par numbered from `id`, its Appear (id + 2) on `shape`.
function click(id: number, shape: number, bounce: string): string {
	return (
		`<p:par><p:cTn id="${id}" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst><p:par><p:cTn id="${id + 1}" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>` +
		`<p:par><p:cTn id="${id + 2}" presetID="1" presetClass="entr" presetSubtype="0" fill="hold" nodeType="clickEffect"${bounce}><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst><p:set><p:cBhvr><p:cTn id="${id + 3}" dur="1" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn><p:tgtEl><p:spTgt spid="${shape}"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set></p:childTnLst></p:cTn></p:par>` +
		"</p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par>"
	)
}

const BOUNCE = ' p14:presetBounceEnd="50000"'
const ALTERNATE = `<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:p14="${P14}" Requires="p14">${timing(BOUNCE)}</mc:Choice><mc:Fallback>${timing("")}</mc:Fallback></mc:AlternateContent>`
const BOX =
	'<a:xfrm><a:off x="6000000" y="1000000"/><a:ext cx="1000000" cy="1000000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'

// A deck of one slide with boxes 5 and 6 and the timing `after`, as a session over a drive.
async function open(after: string) {
	const d = await driveSession(
		buildPptx({
			slides: [
				{
					shapes:
						sp(2, "Title 1", 'type="title"', "", body(para("Bounce"))) +
						sp(5, "Box 5", undefined, BOX) +
						sp(6, "Box 6", undefined, BOX),
					after
				}
			]
		}),
		"pptx"
	)
	const slide = d.session.deck.slides[0]

	if (slide === undefined) throw new Error("no slide")

	const done = async (result: ReturnType<typeof d.command>): Promise<void> => {
		expect((await result).ok).toBe(true)
	}

	return {
		remove: (...shapes: number[]) => done(d.command({ family: "shape", kind: "delete", slide, shapes })),
		delay: (delayMs: number) => done(d.command({ family: "timing", kind: "setEffectTiming", slide, node: 5, timing: { delayMs } })),
		undo: () => done(d.undo()),
		save: async () => strFromU8(unzipSync((await d.save()).bytes ?? new Uint8Array())["ppt/slides/slide1.xml"] ?? new Uint8Array())
	}
}

describe("deleting every animated shape of a slide", () => {
	it("gives the timing back with its mc:AlternateContent on an undo after the save", async () => {
		const d = await open(ALTERNATE)

		await d.remove(5)
		expect(await d.save()).not.toContain("p:timing")
		await d.undo()
		expect(await d.save()).toContain(ALTERNATE)
	})

	it.each([
		["in mc:AlternateContent", ALTERNATE],
		["of its own", timing("")]
	])("gives a timing %s back as it was before an edit saved and undone too", async (_name, source) => {
		const d = await open(source)

		await d.delay(700)
		expect(await d.save()).toContain('delay="700"')
		await d.undo()
		await d.remove(5)
		await d.undo()
		expect(await d.save()).toContain(source)

		await d.delay(700)
		await d.save()
		await d.undo()
		await d.remove(5)
		expect(await d.save()).not.toContain("p:timing")
		await d.undo()
		expect(await d.save()).toContain(source)
	})

	it("leaves nothing of a shape deleted once the undo of a saved delete gave the timing back", async () => {
		const both = timing("", click(7, 6, "")).replace('id="7" fill="hold"', 'fill="hold" id="7"')
		const d = await open(both)

		await d.remove(5, 6)
		await d.save()
		await d.undo()
		await d.remove(5)

		const markup = await d.save()

		expect(markup).toContain('spid="6"')
		expect(markup).not.toContain('spid="5"')
		await d.undo()
		expect(await d.save()).toContain(both)
	})
})

describe("deleting an animated shape beside another", () => {
	it("gives its effect back as it was edited before the delete", async () => {
		const d = await open(timing("", click(7, 6, "")))

		await d.delay(700)
		await d.remove(5)
		expect(await d.save()).not.toContain('delay="700"')
		await d.undo()
		expect(await d.save()).toContain('delay="700"')
		await d.undo()
		expect(await d.save()).toContain(timing("", click(7, 6, "")))
	})

	it("gives the parts the edit left as they are back with what only the file says of them", async () => {
		const bounce = ' p14:bounceEnd="40000"'
		const alternate = (each: string): string =>
			timing("", click(7, 6, "")).replaceAll('dur="1" fill="hold"', `dur="1" fill="hold"${each}`)
		const source = `<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:p14="${P14}" Requires="p14">${alternate(bounce)}</mc:Choice><mc:Fallback>${alternate("")}</mc:Fallback></mc:AlternateContent>`
		const d = await open(source)

		await d.delay(700)
		await d.remove(5)
		await d.save()
		await d.undo()

		const markup = await d.save()

		expect(markup).toContain('delay="700"')
		expect(markup.split(bounce)).toHaveLength(3)
		await d.undo()
		expect(await d.save()).toContain(source)
	})

	it("gives two of one click back, each deleted and saved, by two undos", async () => {
		const end = "</p:set></p:childTnLst></p:cTn></p:par>"
		const with6 = click(9, 6, "")
			.replace(/^[\s\S]*?(?=<p:par><p:cTn id="11")/u, "")
			.replace("clickEffect", "withEffect")
		const both = timing("").replace(end, end + with6.slice(0, with6.indexOf(end) + end.length))
		const d = await open(both)

		for (const shape of [5, 6]) {
			await d.remove(shape)
			await d.save()
		}

		await d.undo()
		await d.undo()

		const markup = await d.save()

		for (const shape of [5, 6]) expect(markup).toContain(`spid="${String(shape)}"`)
	})
})
