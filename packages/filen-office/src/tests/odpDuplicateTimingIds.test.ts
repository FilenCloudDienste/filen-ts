import { describe, expect, it } from "vitest"
import { renameIds } from "../core/odp/write/integrity"
import { decodeUtf8, encodeUtf8, parseXml } from "../core/xml/index"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { odpParts } from "../dom/presentation/engine/open/odp"
import type { SlideNode, SlideRef } from "../core/presentation/model"
import { ODP_DECK, changes, entriesOf, odpApplier, openOdpDeck, saveDeck, shapeNamed, slideAt, text } from "./odpWriteFixtures"

// A duplicated page's SMIL begin/end values follow its renamed IDs: the transition par ("<page id>.begin") and the
// click triggers ("<shape id>.click") of the copy name the copy's page and shapes, not the original's.

const TIMED_PAGE =
	'<draw:page draw:name="Timed" draw:master-page-name="M" xml:id="pid1" draw:id="pid1">' +
	'<draw:custom-shape draw:name="Trigger" draw:style-name="gr1" svg:x="3cm" svg:y="6cm" svg:width="4cm" svg:height="2cm" xml:id="id2" draw:id="id2"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="ellipse"/></draw:custom-shape>' +
	'<anim:par presentation:node-type="timing-root">' +
	'<anim:par smil:begin="pid1.begin"><anim:transitionFilter smil:dur="1.6s" smil:type="fade" smil:subtype="crossfade"/></anim:par>' +
	'<anim:seq presentation:node-type="interactive-sequence"><anim:par smil:begin="id2.click"><anim:par smil:begin="0s">' +
	'<anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="on-click" presentation:preset-class="exit" presentation:preset-id="ooo-exit-dissolve">' +
	'<anim:set smil:begin="0.499s" smil:dur="0.001s" smil:fill="hold" smil:targetElement="id2" smil:attributeName="visibility" smil:to="hidden"/>' +
	"</anim:par></anim:par></anim:par></anim:seq></anim:par>" +
	"</draw:page>"

function timedDeck(): Uint8Array {
	const settings = ODP_DECK.body.indexOf("<presentation:settings")

	return odpBytes({ ...ODP_DECK, body: ODP_DECK.body.slice(0, settings) + TIMED_PAGE + ODP_DECK.body.slice(settings) })
}

function pageOf(xml: string, from: number): string {
	return /<draw:page [^>]*>.*?<\/draw:page>/su.exec(xml.slice(from))?.[0] ?? ""
}

function clickShapes(value: unknown, out: number[] = []): number[] {
	if (Array.isArray(value)) for (const each of value) clickShapes(each, out)
	else if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>
		const target = record["tgtEl"] as { kind?: string; shape?: number } | undefined

		if (record["evt"] === "onClick" && target?.kind === "shape" && target.shape !== undefined) out.push(target.shape)

		for (const each of Object.values(record)) clickShapes(each, out)
	}

	return out
}

describe("ODP duplicate: SMIL timing follows renamed IDs", () => {
	it("renames the transition par's page id and the click trigger's shape id in the copy only", async () => {
		const opened = await openOdpDeck(timedDeck())
		const apply = odpApplier(opened)
		const timed = slideAt(opened, 3)

		expect(apply({ family: "slide", kind: "duplicate", slide: timed.ref })).toBeUndefined()

		const saved = await saveDeck(opened, changes("slideList"))

		expect(saved.outcome.kind === "refused" ? saved.outcome : "written").toBe("written")

		const content = text((await entriesOf(saved.bytes)).get("content.xml"))
		const original = pageOf(content, content.indexOf('draw:name="Timed"') - 11)
		const copy = pageOf(content, content.indexOf('draw:name="Timed (2)"') - 11)

		expect(original).toBe(TIMED_PAGE)
		expect(copy).toContain('xml:id="pid1_2" draw:id="pid1_2"')
		expect(copy).toContain('<anim:par smil:begin="pid1_2.begin">')
		expect(copy).toContain('<anim:par smil:begin="id2_2.click">')
		expect(copy).toContain('smil:targetElement="id2_2"')
		expect(copy).not.toMatch(/"(?:pid1|id2)\./u)

		const reopened = await openOdpDeck(saved.bytes)
		const back = slideAt(reopened, 4)

		expect(back.transition?.durationMs).toBe(1600)
		expect(clickShapes(back.timing)).toEqual([shapeNamed(back, "Trigger").id])
		expect(clickShapes(slideAt(reopened, 3).timing)).toEqual([shapeNamed(slideAt(reopened, 3), "Trigger").id])
	})

	it("follows a form control's id and the labels naming it in the copy only", async () => {
		const page =
			'<draw:page draw:name="Form" draw:master-page-name="M"><office:forms><form:form form:name="F">' +
			'<form:button form:name="Go" xml:id="control1" form:id="control1"/><form:text form:name="In" xml:id="control2" form:id="control2"/>' +
			'<form:fixed-text form:name="L" xml:id="control3" form:id="control3" form:for="control1,control2"/></form:form></office:forms>' +
			'<draw:control draw:name="Ctl" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="1cm" draw:control="control1"/></draw:page>'
		const forms = page.replace("<office:forms>", '<office:forms xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0">')
		const opened = await openOdpDeck(odpBytes({ body: forms }))

		expect(odpApplier(opened)({ family: "slide", kind: "duplicate", slide: slideAt(opened, 0).ref })).toBeUndefined()

		const saved = await saveDeck(opened, changes("slideList"))

		expect(saved.outcome.kind === "refused" ? saved.outcome : "written").toBe("written")

		const content = text((await entriesOf(saved.bytes)).get("content.xml"))
		const copy = pageOf(content, content.indexOf('draw:name="Form (2)"') - 11)

		expect(pageOf(content, content.indexOf('draw:name="Form"') - 11)).toBe(forms)
		expect(copy).toContain('xml:id="control1_2" form:id="control1_2"')
		expect(copy).toContain('draw:control="control1_2"')
		expect(copy).toContain('form:for="control1_2,control2_2"')
	})

	it("matches the longest renamed ID before '.', keeps offsets, spacing and values naming no renamed ID", () => {
		const markup =
			'<root><page xml:id="a.b" draw:id="a"><set smil:begin="a.b.click+0.5s; a.end ;next;0s;other.click;indefinite" smil:end="a.b.end-1s" anim:sub-item="a"/></page></root>'
		const document = parseXml(encodeUtf8(markup))
		const page = document.firstChildElement(document.documentElement())
		const editor = renameIds(
			document,
			page,
			new Set(["a.b", "a", "a_2"]),
			(_node, name) => name,
			node => document.name(node)
		)

		if (editor === undefined) throw new Error("nothing renamed")

		const out = decodeUtf8(editor.serialize(), 0, editor.serialize().length)

		expect(out).toContain('xml:id="a.b_2" draw:id="a_3"')
		expect(out).toContain('smil:begin="a.b_2.click+0.5s; a_3.end ;next;0s;other.click;indefinite"')
		expect(out).toContain('smil:end="a.b_2.end-1s"')
		expect(out).toContain('anim:sub-item="a"')
	})
})

describe("ODP pages written from held markup: ids unique in the document", () => {
	const idsOf = (page: string): string[] => [...page.matchAll(/<[^>]*\sxml:id="([^"]*)"/gu)].map(match => match[1] ?? "")

	// Each page of the content whose ids another page has, or that names an id it does not have.
	function broken(content: string): string[] {
		const pages = [...content.matchAll(/<draw:page .*?<\/draw:page>/gsu)].map(match => match[0])
		const seen = new Set<string>()
		const out: string[] = []

		for (const page of pages) {
			const name = /draw:name="([^"]*)"/u.exec(page)?.[1] ?? ""
			const own = idsOf(page)
			const named = [
				...[...page.matchAll(/smil:targetElement="([^"]*)"/gu)].map(match => match[1] ?? ""),
				...[...page.matchAll(/smil:begin="([^".]+)\.(?:begin|click)"/gu)].map(match => match[1] ?? "")
			]

			if (own.length === 0 || new Set(own).size !== own.length || own.some(id => seen.has(id))) out.push(`${name} ids ${own.join()}`)
			if (named.length === 0 || named.some(id => !own.includes(id))) out.push(`${name} names ${named.join()}`)

			for (const id of own) seen.add(id)
		}

		return out
	}

	const deck = (): Uint8Array => odpBytes({ ...ODP_DECK, body: TIMED_PAGE })

	async function opened() {
		const d = await driveSession(deck())

		await odpParts(d.session.deck)?.parseAll()

		const save = async (): Promise<string> => {
			const saved = await d.save()

			expect(saved.result).toMatchObject({ kind: "written" })

			return text((await entriesOf(saved.bytes as Uint8Array)).get("content.xml"))
		}
		const first = d.session.deck.slides[0] as SlideRef

		expect(await d.command({ family: "slide", kind: "add", at: 1, layout: slideOf(d, first).parent as SlideRef })).toMatchObject({
			ok: true
		})

		return { d, save, first }
	}

	const slideOf = (d: Awaited<ReturnType<typeof driveSession>>, ref: SlideRef) => d.session.deck.nodes.get(ref) as SlideNode
	const timed = (content: string): string => content.replace(/<draw:page draw:name="(?!Timed)[^"]*".*?<\/draw:page>/gsu, "")

	it("a slide restored after a save, then duplicated: the original keeps its ids, the copy has its own", async () => {
		const { d, save, first } = await opened()

		await d.command({ family: "slide", kind: "delete", slides: [first] })
		await save()
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.command({ family: "slide", kind: "duplicate", slide: first })).toMatchObject({ ok: true })

		const content = await save()

		expect(content).toContain(TIMED_PAGE)
		expect(content).toContain('draw:name="Timed (2)"')
		expect(broken(timed(content))).toEqual([])
	})

	it("a slide duplicated while a save uploads, the copy moved before its original: the original keeps its ids", async () => {
		const { d, save, first } = await opened()
		const release = d.drive.hold()
		const begun = d.begin()

		await expect.poll(() => d.drive.received).toBeGreaterThan(0)
		expect(await d.command({ family: "slide", kind: "duplicate", slide: first })).toMatchObject({ ok: true })
		release()
		await (await begun).commit()

		const copy = d.session.deck.slides[1] as SlideRef

		expect(await d.command({ family: "slide", kind: "move", slides: [copy], to: 0 })).toMatchObject({ ok: true })

		const content = await save()

		expect(content.indexOf('draw:name="Timed (2)"')).toBeLessThan(content.indexOf('draw:name="Timed"'))
		expect(content).toContain(TIMED_PAGE)
		expect(broken(timed(content))).toEqual([])
	})

	it("a slide restored after a save keeps its bytes when no other page has its ids", async () => {
		const { d, save, first } = await opened()
		const before = await save()

		await d.command({ family: "slide", kind: "delete", slides: [first] })
		await save()
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await save()).toBe(before)
	})
})
