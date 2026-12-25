import { describe, expect, it } from "vitest"
import type { DeckOp, ThemeColorScheme, ThemeFontScheme } from "../core/presentation/edit/ops"
import type { SlideRef } from "../core/presentation/model"
import { customisedTheme } from "../core/presentation/edit/themeScheme"
import { themeColorsOp, themeFontsOp } from "../core/presentation/edit/commands/design"
import { designInfo } from "../core/presentation/edit/apply/design"
import { isRefused } from "../core/presentation/refusal"
import { parseTheme } from "../core/docx/theme/index"
import { encodeUtf8, parseXml } from "../core/xml/index"
import { viewCapability } from "../dom/presentation/engine/view"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { editHarness, type EditHarness } from "./presentationEditFixtures"
import { partsOf, rebaseSession, saveEdits, text } from "./pptxWriteFixtures"
import { designDeck, designOdp } from "./presentationDesignFixtures"
import { driveSession } from "./odpWriteDrive"
import { memorySink } from "../core/opc/index"
import { freshPptx } from "../core/pptx/index"
import { pptxSaveSource } from "../dom/presentation/engine/save"

// Design > Variants > Colors and Fonts: a theme part's colour and font schemes set by the user, drawn at once, saved
// into the theme part (nothing else of the package changes), undone back to the part's own bytes, and refused where
// the format has no theme part.

const A = "http://schemas.openxmlformats.org/drawingml/2006/main"

const COLORS: ThemeColorScheme = {
	name: "Custom 1",
	colors: {
		dk1: "000000",
		lt1: "FFEEDD",
		dk2: "112233",
		lt2: "EEEEEE",
		accent1: "C00000",
		accent2: "00B050",
		accent3: "0070C0",
		accent4: "7030A0",
		accent5: "FFC000",
		accent6: "808080",
		hlink: "0563C1",
		folHlink: "954F72"
	}
}

const FONTS: ThemeFontScheme = { name: "Custom fonts", major: "Georgia", minor: "Segoe UI" }

async function run(h: EditHarness, op: DeckOp): Promise<number> {
	const result = await h.command(op)

	if (!result.ok) throw new Error(`refused: ${JSON.stringify(result)}`)

	return result.revision
}

function masterOf(h: EditHarness): SlideRef {
	const master = h.session.deck.masters[0]

	if (master === undefined) throw new Error("no master")

	return master
}

function info(h: EditHarness) {
	return designInfo(h.session.deck, part => pptxParts(h.session.deck)?.theme(part)).themes[0]
}

const THEME_PART = "ppt/theme/theme1.xml"

describe("a theme part's schemes", () => {
	const office =
		`<a:theme xmlns:a="${A}" name="Office"><a:themeElements><a:clrScheme name="Office">` +
		'<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>' +
		'<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>' +
		'<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>' +
		'<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>' +
		'<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>' +
		'<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>' +
		'<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/>' +
		'<a:font script="Jpan" typeface="Yu Gothic Light"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/>' +
		'<a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"/></a:themeElements></a:theme>'

	it("writes the changed slots as sRGB, keeps a system colour that already shows its value and names the scheme", () => {
		const bytes = customisedTheme(encodeUtf8(office), { ...COLORS, colors: { ...COLORS.colors, lt1: "FFFFFF" } }, undefined)

		if (isRefused(bytes)) throw new Error(bytes.reason)

		const markup = text(bytes)
		const theme = parseTheme(parseXml(bytes))

		expect(markup).toContain('<a:clrScheme name="Custom 1">')
		expect(markup).toContain('<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>')
		expect(markup).toContain('<a:accent1><a:srgbClr val="C00000"/></a:accent1>')
		expect(theme.colors.get("dk2")).toBe("112233")
		// The font scheme is untouched.
		expect(markup).toContain('<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/>')
	})

	it("changes only the Latin heading and body typefaces of the font scheme", () => {
		const bytes = customisedTheme(encodeUtf8(office), undefined, { name: 'A & "B"', major: "Georgia", minor: "Arial" })

		if (isRefused(bytes)) throw new Error(bytes.reason)

		const markup = text(bytes)

		expect(markup).toContain('<a:fontScheme name="A &amp; &quot;B&quot;"><a:majorFont><a:latin typeface="Georgia"/>')
		expect(markup).toContain('<a:font script="Jpan" typeface="Yu Gothic Light"/>')
		expect(markup).toContain('<a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/>')
		expect(markup).toContain('<a:clrScheme name="Office">')
	})

	it("refuses a part that is no theme", () => {
		expect(isRefused(customisedTheme(encodeUtf8(`<a:theme xmlns:a="${A}"/>`), COLORS, undefined))).toBe(true)
	})
})

describe("Colors and Fonts on a pptx deck", () => {
	it("draws the slides with the new colours and tells the page the theme's scheme", async () => {
		const h = await editHarness(await designDeck(["title", "obj"]))
		const slide = h.session.deck.slides[1]

		if (slide === undefined) throw new Error("no slide")

		const [before] = await viewCapability.render(h.context, [slide])

		await run(h, themeColorsOp(masterOf(h), COLORS))

		const [after] = await viewCapability.render(h.context, [slide])
		const event = h.events.findLast(each => each.type === "changed")
		const sent = event?.type === "changed" ? event.info?.design?.themes[0] : undefined

		expect(before?.background.paints).toEqual([{ kind: "solid", color: 0xffffffff }])
		expect(after?.background.paints).toEqual([{ kind: "solid", color: 0xffeeddff }])
		expect(event?.type === "changed" ? event.slides : []).toContain(slide)
		expect(sent?.colors?.background).toBe("FFEEDD")
		expect(sent?.colors?.accents[0]).toBe("C00000")
		expect(sent?.scheme?.dk2).toBe("112233")
		expect(sent?.custom).toEqual({ colors: "Custom 1" })
		h.close()
	})

	it("saves only the theme part, and an undo writes the part's own bytes back", async () => {
		const bytes = await designDeck(["title", "obj"])
		const h = await editHarness(bytes)
		const original = await partsOf(bytes)
		const first = await saveEdits(h, await run(h, themeColorsOp(masterOf(h), COLORS)))
		const saved = await partsOf(first)
		const theme = parseTheme(parseXml(saved.get(THEME_PART) ?? new Uint8Array()))

		expect(theme.colors.get("accent1")).toBe("C00000")
		expect(text(saved.get(THEME_PART))).toContain('name="Custom 1"')

		for (const [name, data] of original) if (name !== THEME_PART) expect(saved.get(name), name).toEqual(data)

		await rebaseSession(h, bytes, first)

		const undone = await h.undo()

		if (!undone.ok) throw new Error("undo")

		expect(info(h)?.custom).toBeUndefined()

		const second = await partsOf(await saveEdits(h, undone.revision))

		expect(second.get(THEME_PART)).toEqual(original.get(THEME_PART))
		h.close()
	})

	it("sets the fonts beside the colours, and the theme's own fonts back", async () => {
		const h = await editHarness(await designDeck(["title", "obj"]))
		const master = masterOf(h)
		const own = info(h)?.fonts

		await run(h, themeColorsOp(master, COLORS))
		await run(h, themeFontsOp(master, FONTS))

		expect(info(h)?.fonts).toEqual({ major: "Georgia", minor: "Segoe UI" })
		expect(info(h)?.colors?.accents[0]).toBe("C00000")
		expect(info(h)?.custom).toEqual({ colors: "Custom 1", fonts: "Custom fonts" })

		await run(h, themeFontsOp(master, "theme"))

		expect(info(h)?.fonts).toEqual(own)
		expect(info(h)?.custom).toEqual({ colors: "Custom 1" })

		// Undo the reset, then the fonts: the colours stay through both.
		await h.undo()
		expect(info(h)?.fonts).toEqual({ major: "Georgia", minor: "Segoe UI" })
		await h.undo()
		expect(info(h)?.fonts).toEqual(own)
		expect(info(h)?.colors?.accents[0]).toBe("C00000")

		const saved = await partsOf(await saveEdits(h, h.session.deck.revision))

		expect(text(saved.get(THEME_PART))).toContain('name="Custom 1"')
		h.close()
	})

	it("keeps the schemes on a gallery theme's part the save adds", async () => {
		const h = await editHarness(await designDeck(["title", "obj"]))

		await run(h, {
			family: "design",
			kind: "setTheme",
			theme: { kind: "gallery", id: "slate", variant: 0 },
			slides: [...h.session.deck.slides]
		})

		const gallery = h.session.deck.masters[1]

		if (gallery === undefined) throw new Error("no gallery master")

		await run(h, themeFontsOp(gallery, FONTS))

		const saved = await partsOf(await saveEdits(h, h.session.deck.revision))
		const added = h.session.deck.nodes.get(gallery)?.theme?.part.slice(1) ?? ""
		const theme = parseTheme(parseXml(saved.get(added) ?? new Uint8Array()))

		expect(theme.major.latin).toBe("Georgia")
		expect(theme.minor.latin).toBe("Segoe UI")
		// Written with its XML declaration, as every part the save makes.
		expect(text(saved.get(added))).toMatch(/^<\?xml version="1\.0" encoding="UTF-8" standalone="yes"\?>/u)
		h.close()
	})

	it("writes the customised theme into a fresh package, with the source part's relationships", async () => {
		const h = await editHarness(await designDeck(["title", "obj"]))

		await run(h, themeColorsOp(masterOf(h), COLORS))

		const sink = memorySink()

		expect(await freshPptx(h.session.deck, pptxSaveSource(h.session), sink, {})).toMatchObject({ kind: "written" })

		const parts = await partsOf(sink.bytes().slice())
		const themes = [...parts].filter(([name]) => /^ppt\/theme\/[^/]+\.xml$/u.test(name))

		expect(themes.map(([, data]) => parseTheme(parseXml(data)).colors.get("accent1"))).toEqual(["C00000"])
		h.close()
	})

	it("draws a gallery theme's custom colours after the theme leaves the deck and an undo or redo brings it back", async () => {
		const h = await editHarness(await designDeck(["title", "obj"]))
		const deck = h.session.deck
		const slide = deck.slides[1]
		const theme = (id: string): DeckOp => ({
			family: "design",
			kind: "setTheme",
			theme: { kind: "gallery", id, variant: 0 },
			slides: [...deck.slides]
		})
		const colored = (lt1: string): DeckOp =>
			themeColorsOp(deck.masters[1] as SlideRef, { ...COLORS, name: lt1, colors: { ...COLORS.colors, lt1 } })

		if (slide === undefined) throw new Error("no slide")

		// Rendered at every step, as the page shows it: a drawn theme is kept by its revision.
		const drawn = async (step: Promise<unknown>): Promise<unknown> => {
			await step

			return (await viewCapability.render(h.context, [slide]))[0]?.background.paints
		}
		const paint = (color: number): unknown => [{ kind: "solid", color }]

		expect(await drawn(run(h, theme("slate")))).toEqual(paint(0xffffffff))
		expect(await drawn(run(h, colored("FFEEDD")))).toEqual(paint(0xffeeddff))
		await drawn(run(h, theme("ember")))
		expect(await drawn(h.undo())).toEqual(paint(0xffeeddff))
		expect(await drawn(run(h, colored("00FF00")))).toEqual(paint(0x00ff00ff))
		expect(await drawn(run(h, { family: "design", kind: "setVariant", master: deck.masters[1] as SlideRef, variant: 3 }))).not.toEqual(
			paint(0x00ff00ff)
		)
		expect(await drawn(h.undo())).toEqual(paint(0x00ff00ff))

		// Back before the theme, and on it again with other colours.
		for (let step = 0; step < 3; step++) await drawn(h.undo())

		expect(await drawn(h.redo())).toEqual(paint(0xffffffff))
		expect(await drawn(run(h, colored("0000FF")))).toEqual(paint(0x0000ffff))
		h.close()
	})

	it("refuses colours that are no six hex digits", async () => {
		const h = await editHarness(await designDeck(["title"]))
		const result = await h.command(themeColorsOp(masterOf(h), { ...COLORS, colors: { ...COLORS.colors, accent1: "red" } }))

		expect(result.ok).toBe(false)
		h.close()
	})
})

describe("Colors and Fonts on an ODP deck", () => {
	it("are refused: ODF has no theme part", async () => {
		const d = await driveSession(await designOdp(1))
		const master = d.session.deck.masters[0]

		if (master === undefined) throw new Error("no master")

		const result = await d.command(themeColorsOp(master, COLORS))

		expect(result.ok).toBe(false)
	})
})
