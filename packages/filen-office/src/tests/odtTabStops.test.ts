import { TextSelection } from "prosemirror-state"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { describe, expect, it } from "vitest"
import { pageLines } from "./layoutFixtures"
import { odtBytes, odtLayout, partText, translated, type OdtParts } from "./odtFixtures"
import { editOdt, odtSource, paragraphAt, saveOdt, zipPartText } from "./odtWriteFixtures"

// A paragraph's or style's own style:tab-stops replace those it inherits (ODF 1.3 Part 3 §17.7), where w:tabs adds to them.

const stop = (position: string, type = ""): string =>
	`<style:tab-stop style:position="${position}"${type === "" ? "" : ` style:type="${type}"`}/>`
const own = (...stops: string[]): string =>
	`<style:paragraph-properties><style:tab-stops>${stops.join("")}</style:tab-stops></style:paragraph-properties>`
const style = (name: string, parent: string, properties: string): string =>
	`<style:style style:name="${name}" style:family="paragraph"${parent === "" ? "" : ` style:parent-style-name="${parent}"`}>${properties}</style:style>`
const STYLES = `<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style>${style("Standard", "", "")}${style("Header", "Standard", own(stop("100pt", "center"), stop("200pt", "right")))}`
const RELATIVE = '<config:config-item config:name="TabsRelativeToIndent" config:type="boolean">true</config:config-item>'
const ABSOLUTE = '<config:config-item config:name="TabsRelativeToIndent" config:type="boolean">false</config:config-item>'
const CLEARED = '<w:tab w:val="clear" w:pos="2000"/><w:tab w:val="clear" w:pos="4000"/>'
const tabsOf = (xml: string): string[] =>
	[...xml.matchAll(/<w:p>(?:(?!<\/w:p>).)*/gu)].map(([p]) => /<w:tabs>(.*?)<\/w:tabs>/u.exec(p)?.[1] ?? "")

describe("ODT tab stops of a paragraph's own", () => {
	it("replace its style's, an empty list leaving none", async () => {
		const parts: OdtParts = {
			styles: STYLES,
			automatic: `${style("T1", "Header", own(stop("300pt")))}${style("T0", "Header", own())}${style("T2", "Header", own(stop("100pt"), stop("300pt")))}`,
			body: ["Header", "T1", "T0", "T2"].map(name => `<text:p text:style-name="${name}">a<text:tab/>b</text:p>`).join("")
		}

		expect(tabsOf(partText(await translated(parts), "word/document.xml"))).toEqual([
			"",
			`${CLEARED}<w:tab w:val="left" w:pos="6000"/>`,
			CLEARED,
			'<w:tab w:val="clear" w:pos="4000"/><w:tab w:val="left" w:pos="2000"/><w:tab w:val="left" w:pos="6000"/>'
		])

		const [header, moved, none] = pageLines((await odtLayout(odtBytes(parts))).layout, 0).map(line => line.width)

		expect(moved).toBeGreaterThan(400)
		expect(none).toBeLessThan((header ?? 0) - 40)
	})

	it("replace those of the style a common style is based on", async () => {
		const translation = await translated({
			styles: `${STYLES}${style("Sub", "Header", own(stop("300pt")))}${style("Bare", "Header", own())}${style("Wide", "Header", '<style:paragraph-properties fo:margin-left="1cm"/>')}`,
			settings: RELATIVE,
			body: "<text:p>x</text:p>"
		})
		const tabs = (name: string): string | undefined =>
			new RegExp(`w:styleId="${name}">(?:(?!</w:style>).)*?<w:tabs>(.*?)</w:tabs>`, "u").exec(
				partText(translation, "word/styles.xml")
			)?.[1]

		expect(tabs("Sub")).toBe(`${CLEARED}<w:tab w:val="left" w:pos="6000"/>`)
		expect(tabs("Bare")).toBe(CLEARED)
		// None of its own: the style's stay where they are, moved by each paragraph.
		expect(tabs("Wide")).toBeUndefined()
	})

	it("clear the style's where its own indent puts them", async () => {
		const [tabs] = tabsOf(
			partText(
				await translated({
					styles: `${STYLES}${style("Indented", "", '<style:paragraph-properties fo:margin-left="20pt"><style:tab-stops><style:tab-stop style:position="50pt"/></style:tab-stops></style:paragraph-properties>')}`,
					settings: RELATIVE,
					automatic: style(
						"T1",
						"Indented",
						'<style:paragraph-properties fo:margin-left="60pt"><style:tab-stops><style:tab-stop style:position="80pt"/></style:tab-stops></style:paragraph-properties>'
					),
					body: '<text:p text:style-name="T1">a<text:tab/>b</text:p>'
				}),
				"word/document.xml"
			)
		)

		expect(tabs).toBe('<w:tab w:val="clear" w:pos="1400"/><w:tab w:val="left" w:pos="2800"/>')
	})

	it("replace the default style's", async () => {
		const translation = await translated({
			styles: `<style:default-style style:family="paragraph">${own(stop("100pt"))}</style:default-style>${style("Standard", "", "")}`,
			automatic: style("T0", "Standard", own()),
			body: '<text:p text:style-name="T0">a<text:tab/>b</text:p>'
		})

		expect(tabsOf(partText(translation, "word/document.xml"))).toEqual(['<w:tab w:val="clear" w:pos="2000"/>'])
	})

	it("replace the default style's where a common style states them", async () => {
		const widths = async (defaults: string, standard: string): Promise<number[]> => {
			const parts: OdtParts = {
				styles: `<style:default-style style:family="paragraph">${defaults}<style:text-properties fo:font-size="12pt"/></style:default-style>${style("Standard", "", standard)}${style("Sub", "Standard", "")}`,
				automatic: `${style("T0", "Standard", own())}${style("T1", "Sub", '<style:paragraph-properties fo:text-align="start"/>')}`,
				body: ["Standard", "Sub", "T0", "T1"].map(name => `<text:p text:style-name="${name}">a<text:tab/>b</text:p>`).join("")
			}

			return pageLines((await odtLayout(odtBytes(parts))).layout, 0).map(line => line.width)
		}

		expect(await widths(own(stop("250pt")), own())).toEqual(await widths("", ""))
		expect(await widths(own(stop("250pt")), own(stop("90pt")))).toEqual(await widths("", own(stop("90pt"))))
	})
})

describe("ODT writer: tab stops", () => {
	// The style:tab-stops of the first paragraph's style in the save, which the writer's proof reads back as the edit.
	const save = async (parts: OdtParts, ...commands: DocxEditorCommand[]): Promise<string | undefined> => {
		const editing = await editOdt(odtBytes({ styles: STYLES, ...parts }))
		const { session, editor } = editing

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(editing, 0) + 1)))

		for (const command of commands) expect(await editor.execute(command)).toBe(true)

		const content = await zipPartText((await saveOdt(editing)).bytes)
		const name = /<text:p text:style-name="([^"]+)">a/u.exec(content)?.[1] ?? ""
		const properties = new RegExp(`<style:style [^>]*style:name="${name}".*?</style:style>`, "u").exec(content)?.[0] ?? ""

		return /<style:tab-stops\/>|<style:tab-stops>.*?<\/style:tab-stops>/u.exec(properties)?.[0]
	}
	const positions = (tabs: string | undefined): string[] =>
		[...(tabs ?? "").matchAll(/style:position="([^"]+)"/gu)].map(match => match[1] ?? "")
	const HEADER = { body: '<text:p text:style-name="Header">a<text:tab/>b</text:p>' }
	const set = (position: number, leader = "none"): DocxEditorCommand =>
		({ type: "paragraph.tabs", set: [{ position, alignment: "left", leader }] }) as DocxEditorCommand

	it.each(["none", "dot"])("states the style's with one added (leader %s)", async leader => {
		expect(positions(await save(HEADER, set(1440, leader)))).toEqual(["72pt", "100pt", "200pt"])
	})

	it("adds one where the style has none", async () => {
		expect(positions(await save({ body: "<text:p>a<text:tab/>b</text:p>" }, set(1440)))).toEqual(["72pt"])
	})

	it("states the style's but one cleared", async () => {
		expect(positions(await save(HEADER, { type: "paragraph.tabs", clear: [2000] } as DocxEditorCommand))).toEqual(["200pt"])
	})

	it("states none where all are cleared", async () => {
		expect(await save(HEADER, { type: "paragraph.tabs", clearAll: true } as DocxEditorCommand)).toBe("<style:tab-stops/>")
	})

	it.each([
		["stated beside its style's alignment", '<style:paragraph-properties fo:text-align="center"/>', set(2600), ["130pt"]],
		["beside its style's own", own(stop("220pt")), set(2600), ["130pt", "220pt"]],
		["its style's own, the paragraph aligned", own(stop("220pt")), { type: "align.end" } as DocxEditorCommand, ["220pt"]]
	])(
		"counts those of a list that places its label from the margin from the style's indent: %s",
		async (_name, properties, command, expected) => {
			const level = '<style:list-level-properties text:space-before="10pt" text:min-label-width="18pt"/>'
			const parts = {
				automatic:
					`<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix=".">${level}</text:list-level-style-number></text:list-style>` +
					style("P1", "Standard", properties),
				body: '<text:list text:style-name="L1"><text:list-item><text:p text:style-name="P1">a<text:tab/>b</text:p></text:list-item></text:list>'
			}

			for (const settings of [RELATIVE, undefined])
				expect(positions(await save({ ...parts, ...(settings === undefined ? {} : { settings }) }, command))).toEqual(expected)
		}
	)

	it("counts them from the indent in effect", async () => {
		const indent = { type: "paragraph.indent", start: 400 } as DocxEditorCommand

		expect(positions(await save({ ...HEADER, settings: RELATIVE }, indent, set(1440)))).toEqual(["52pt", "80pt", "180pt"])
	})

	it("keeps a paragraph without any through another change", async () => {
		expect(
			await save({ automatic: style("T0", "Header", own()), body: '<text:p text:style-name="T0">a<text:tab/>b</text:p>' }, {
				type: "align.center"
			} as DocxEditorCommand)
		).toBe("<style:tab-stops/>")
	})

	it("leaves them to the style again once the paragraph has none of its own", async () => {
		expect(
			await save(
				{ automatic: style("T1", "Header", own(stop("300pt"))), body: '<text:p text:style-name="T1">a<text:tab/>b</text:p>' },
				{
					type: "paragraph.tabs",
					clear: [6000],
					set: [
						{ position: 2000, alignment: "center", leader: "none" },
						{ position: 4000, alignment: "right", leader: "none" }
					]
				} as DocxEditorCommand
			)
		).toBeUndefined()
	})
})

describe("ODT writer: tab stops of what is based on a style given others", () => {
	const OTHER = style("Other", "Standard", own(stop("150pt")))
	const paragraph = (name: string): string => `<text:p text:style-name="${name}">a<text:tab/>b</text:p>`
	const PLAIN = style("Plain", "Standard", '<style:paragraph-properties fo:margin-left="20pt"/>')
	const rebase = (styleId: string, basedOn: string): DocxEditorCommand => ({ type: "style.modify", styleId, definition: { basedOn } })
	// The positions each style named states in the save, which the writer's proof reads back as the edit.
	const save = async (parts: OdtParts, command: DocxEditorCommand): Promise<(name: string) => string | undefined> => {
		const editing = await editOdt(odtBytes(parts))

		editing.session.dispatch(
			editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, paragraphAt(editing, 0) + 1))
		)
		expect(await editing.editor.execute(command)).toBe(true)

		const { bytes } = await saveOdt(editing)
		const xml = (await zipPartText(bytes)) + (await zipPartText(bytes, "styles.xml"))
		const used = /<text:p text:style-name="([^"]+)">a/u.exec(xml)?.[1] ?? ""

		return name => {
			const element = new RegExp(
				`<style:style [^>]*style:name="${name === "" ? used : name}"(?:[^>]*/>|.*?</style:style>)`,
				"u"
			).exec(xml)?.[0]
			const tabs = /<style:tab-stops\/>|<style:tab-stops>.*?<\/style:tab-stops>/u.exec(element ?? "")?.[0]

			return tabs === undefined ? undefined : [...tabs.matchAll(/style:position="([^"]+)"/gu)].map(match => match[1]).join(" ")
		}
	}

	describe.each([ABSOLUTE, RELATIVE])("settings %s", settings => {
		const from = settings === RELATIVE ? 20 : 0
		// Of 20pt more or less where they count from the indent of 20pt.
		const at = (...positions: number[]): string => positions.map(value => `${value - from}pt`).join(" ")

		it("adds the new ones to a paragraph's own", async () => {
			const automatic = style("T1", "Plain", own(stop(at(300))))
			const tabs = await save({ styles: STYLES + PLAIN, settings, automatic, body: paragraph("T1") }, rebase("Plain", "Header"))

			expect(tabs("")).toBe(at(100, 200, 300))
		})

		it("adds the new ones to a paragraph's own where the style had others", async () => {
			const tabs = await save(
				{
					styles: STYLES + OTHER + style("Ind", "Header", '<style:paragraph-properties fo:margin-left="20pt"/>'),
					settings,
					automatic: style("T1", "Ind", own(stop(at(100)))),
					body: paragraph("T1")
				},
				rebase("Ind", "Other")
			)

			expect(tabs("")).toBe(at(100, 150))
		})

		it("adds the new ones to those of a style based on it", async () => {
			const tabs = await save(
				{
					styles: STYLES + PLAIN + style("Kid", "Plain", own(stop(at(150)))),
					settings,
					body: paragraph("Kid")
				},
				rebase("Plain", "Header")
			)

			expect(tabs("Kid")).toBe(at(100, 150, 200))
		})
	})

	it("adds the new ones to a list paragraph's own, counted from the list's indent", async () => {
		const tabs = await save(
			{
				styles: STYLES + PLAIN,
				settings: RELATIVE,
				automatic: `${style("T1", "Plain", own(stop("300pt")))}<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:margin-left="50pt" fo:text-indent="-18pt"/></style:list-level-properties></text:list-level-style-number></text:list-style>`,
				body: `<text:list text:style-name="L1"><text:list-item>${paragraph("T1")}</text:list-item></text:list>${paragraph("T1")}`
			},
			rebase("Plain", "Header")
		)

		expect(tabs("")).toBe("50pt 150pt 300pt")
		expect(tabs("T1")).toBe("80pt 180pt 300pt")
	})

	it.each([
		["a paragraph's own", style("T1", "Ind", '<style:paragraph-properties fo:margin-left="30pt"/>'), "T1", "100pt 120pt 200pt"],
		["its style's", "", "Ind", "100pt 130pt 200pt"]
	])("adds the new ones where the others count from %s indent", async (_name, automatic, name, expected) => {
		const tabs = await save(
			{
				styles: STYLES + OTHER + style("Ind", "Header", '<style:paragraph-properties fo:margin-left="20pt"/>'),
				settings: RELATIVE,
				automatic,
				body: paragraph(name)
			},
			rebase("Header", "Other")
		)

		expect(tabs("")).toBe(expected)
	})

	it.each([
		[ABSOLUTE, undefined],
		[RELATIVE, "80pt 180pt"]
	])("shows the new ones where an empty list hid none (%s)", async (settings, expected) => {
		const tabs = await save(
			{
				styles: STYLES + PLAIN + style("Kid", "Plain", own()),
				settings,
				automatic: style("T0", "Plain", own()),
				body: paragraph("T0") + paragraph("Kid")
			},
			rebase("Plain", "Header")
		)

		expect(tabs("T0")).toBe(expected)
		expect(tabs("Kid")).toBe(expected)
	})

	it("leaves the style's to a paragraph with an empty list given another style", async () => {
		const tabs = await save(
			{ styles: STYLES, automatic: style("T0", "Standard", own()), body: paragraph("T0") },
			{
				type: "style.apply",
				styleId: "Header"
			}
		)

		expect(tabs("T0")).toBe("")
		expect(tabs("Header")).toBe("100pt 200pt")
	})

	it("adds the new ones in a header", async () => {
		const tabs = await save(
			{
				styles: STYLES + PLAIN,
				settings: ABSOLUTE,
				stylesAutomatic: `<style:page-layout style:name="pm1"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin="2cm"/><style:header-style/></style:page-layout>${style("H1", "Plain", own(stop("300pt")))}`,
				masters: `<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header>${paragraph("H1")}</style:header></style:master-page>`,
				body: "<text:p>x</text:p>"
			},
			rebase("Plain", "Header")
		)

		expect(tabs("")).toBe("100pt 200pt 300pt")
	})
})

describe("ODT writer: tab stops a style inherits from one with another left margin", () => {
	const left = (points: number, tabs = ""): string =>
		tabs === ""
			? `<style:paragraph-properties fo:margin-left="${String(points)}pt"/>`
			: `<style:paragraph-properties fo:margin-left="${String(points)}pt"><style:tab-stops>${tabs}</style:tab-stops></style:paragraph-properties>`
	const COMMON =
		style("Stops", "Standard", own(stop("108pt"))) +
		style("Inset", "Stops", left(14.4)) +
		style("Deep", "Inset", "") +
		style("Back", "Inset", left(0)) +
		style("Own", "Inset", left(20, stop("50pt")))
	const LIST =
		'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:margin-left="14.4pt" fo:text-indent="-10pt"/></style:list-level-properties></text:list-level-style-number></text:list-style>'
	const paragraph = (name: string): string => `<text:p text:style-name="${name}">a<text:tab/>b</text:p>`
	const apply = (styleId: string): DocxEditorCommand => ({ type: "style.apply", styleId })
	// What the first paragraph's style states of its own in the save, what a common one does (`given`), and the stops of its
	// w:p as the save reads back.
	const saving = async (
		parts: OdtParts,
		...commands: DocxEditorCommand[]
	): Promise<{
		readonly name: string
		readonly stated: string | undefined
		readonly given: (name: string) => string | undefined
		readonly shown: string
	}> => {
		const editing = await editOdt(odtBytes({ styles: STYLES + COMMON, settings: RELATIVE, ...parts }))
		const { session, editor } = editing

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(editing, 0) + 1)))

		for (const command of commands) expect(await editor.execute(command)).toBe(true)

		const { bytes } = await saveOdt(editing)
		const content = await zipPartText(bytes)
		const name = /<text:p text:style-name="([^"]+)">a/u.exec(content)?.[1] ?? ""
		const styles = await zipPartText(bytes, "styles.xml")
		const stops = (xml: string, of: string): string | undefined => {
			const element = new RegExp(`<style:style [^>]*style:name="${of}"(?:[^>]*/>|.*?</style:style>)`, "u").exec(xml)?.[0] ?? ""
			const tabs = /<style:tab-stops\/>|<style:tab-stops>.*?<\/style:tab-stops>/u.exec(element)?.[0]

			return tabs === undefined ? undefined : [...tabs.matchAll(/style:position="([^"]+)"/gu)].map(match => match[1] ?? "").join(" ")
		}

		return {
			name,
			stated: stops(content, name),
			given: of => stops(styles, of),
			shown: tabsOf(partText((await odtSource(bytes)).translation, "word/document.xml"))[0] ?? ""
		}
	}

	const save = async (parts: OdtParts, ...commands: DocxEditorCommand[]) => {
		const { name, stated, shown } = await saving(parts, ...commands)

		return { name, stated, shown }
	}

	it.each([
		["Inset", "93.6pt"],
		["Deep", "93.6pt"],
		// Counting from the margin the stops do, or its style stating them.
		["Back", undefined],
		["Own", undefined]
	])("stay where they show for a paragraph given the style %s", async (name, stated) => {
		const saved = await save({ body: paragraph("Standard") }, apply(name))

		expect(saved.stated).toBe(stated)
		expect(saved.shown).toBe(stated === undefined ? "" : '<w:tab w:val="left" w:pos="2160"/>')
	})

	it("are not stated for a style that hides them", async () => {
		const styles = STYLES + COMMON + style("Bare", "Stops", own("")) + style("BareIn", "Bare", left(14.4))

		expect(await save({ styles, body: paragraph("Standard") }, apply("BareIn"))).toEqual({
			name: "BareIn",
			stated: undefined,
			shown: ""
		})
	})

	it("stay where they show under a new style", async () => {
		const definition = { basedOn: "Inset" }
		const saved = await save({ body: paragraph("Standard") }, { type: "style.create", kind: "paragraph", name: "Fresh", definition })

		expect(saved.stated).toBe("93.6pt")
	})

	it("are the style's alone where they count from the page margin", async () => {
		expect(await save({ settings: ABSOLUTE, body: paragraph("Standard") }, apply("Inset"))).toEqual({
			name: "Inset",
			stated: undefined,
			shown: ""
		})
	})

	it("stay where they show in a list at the style's margin", async () => {
		const parts = {
			automatic: LIST,
			body: `<text:list text:style-name="L1"><text:list-item>${paragraph("Standard")}</text:list-item></text:list>`
		}

		expect((await save(parts, apply("Inset"))).stated).toBe("93.6pt")
	})

	// Inset counts from the list's margin, Stops from another: the source shows both from the list's.
	it.each(["Inset", "Stops"])("leave a list paragraph typed into its start tag: %s", async name => {
		const tag = `<text:p text:style-name="${name}" xml:id="keep">`
		const editing = await editOdt(
			odtBytes({
				styles: STYLES + COMMON,
				settings: RELATIVE,
				automatic: LIST,
				body: `<text:list text:style-name="L1"><text:list-item>${tag}a<text:tab/>b</text:p></text:list-item></text:list>`
			})
		)

		editing.session.dispatch(editing.session.state.tr.insertText("x", paragraphAt(editing, 0) + 1))

		expect(await zipPartText((await saveOdt(editing)).bytes)).toContain(`${tag}xa<text:tab/>b</text:p>`)
	})

	it("stay where they show through another change of a paragraph that has them", async () => {
		const automatic = style("T1", "Inset", '<style:paragraph-properties fo:background-color="#ffff00"/>')
		const saved = await save({ automatic, body: paragraph("T1") }, { type: "align.center" })

		// Not said by the source either.
		expect(saved.stated).toBeUndefined()
		expect(saved.shown).toBe('<w:tab w:val="clear" w:pos="2160"/><w:tab w:val="left" w:pos="2448"/>')
	})

	// The stop shows 108pt from the page margin or, counted from the paragraph's, from there.
	it.each(["Inset", "Deep", "Back"])("stay where they show once the style stating them is indented: %s", async name => {
		const saved = await save(
			{ styles: `${STYLES}${COMMON}${style("Plain", "Standard", left(14.4))}`, body: paragraph(name) },
			{ type: "style.modify", styleId: "Stops", definition: { basedOn: "Plain" } }
		)

		expect(saved.stated).toBe("108pt")
	})

	it.each(["Inset", "Deep"])("stay where they show once the style stating them has others: %s", async name => {
		const saved = await saving(
			{ styles: `${STYLES}${COMMON}${style("Other", "Standard", own(stop("150pt")))}`, body: paragraph(name) },
			{ type: "style.modify", styleId: "Stops", definition: { basedOn: "Other" } }
		)

		// Its common style states them: the paragraph stays as it is.
		expect(saved.name).toBe(name)
		expect(saved.given(name)).toBe("108pt 135.6pt")
	})

	it("stay where they show under a style based on another with them", async () => {
		const saved = await save(
			{ styles: `${STYLES}${COMMON}${style("Plain", "Standard", left(14.4))}`, body: paragraph("Plain") },
			{ type: "style.modify", styleId: "Plain", definition: { basedOn: "Inset" } }
		)

		expect(saved.stated).toBe("93.6pt")
	})
})

describe("ODT writer: tab stops of a paragraph in a list, counted from its indent", () => {
	const LIST =
		'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:margin-left="50pt" fo:text-indent="-18pt"/></style:list-level-properties></text:list-level-style-number></text:list-style>'
	const TABBED = style("Tabbed", "Standard", own(stop("60pt")).replace("properties>", 'properties fo:margin-left="36pt">'))
	const CLEAR = '<w:tab w:val="clear" w:pos="1920"/>'
	const pPrOf = (xml: string): string => /<w:p><w:pPr>(.*?)<\/w:pPr>/u.exec(xml)?.[1] ?? ""
	// The first paragraph's properties as the save reads back.
	const save = async (automatic: string, name: string, listed: boolean, command: DocxEditorCommand): Promise<string> => {
		const text = `<text:p text:style-name="${name}">a<text:tab/>b</text:p>`
		const editing = await editOdt(
			odtBytes({
				styles: STYLES + TABBED,
				settings: RELATIVE,
				automatic: LIST + automatic,
				body: listed ? `<text:list text:style-name="L1"><text:list-item>${text}</text:list-item></text:list>` : text
			})
		)

		editing.session.dispatch(
			editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, paragraphAt(editing, 0) + 1))
		)
		expect(await editing.editor.execute(command)).toBe(true)

		return pPrOf(partText((await odtSource((await saveOdt(editing)).bytes)).translation, "word/document.xml"))
	}
	const OWN = style("T1", "Tabbed", own(stop("90pt")))

	it.each([
		["the style's", "", "Tabbed", 2200],
		["its own", OWN, "T1", 2800]
	])("stay where they show in another list: %s", async (_name, automatic, name, position) => {
		expect(await save(automatic, name, true, { type: "list.bullet" })).toContain(`${CLEAR}<w:tab w:val="left" w:pos="${position}"/>`)
	})

	it("stay where they show in a list the paragraph is put in", async () => {
		const indented = style("T1", "Standard", own(stop("90pt")))

		expect(await save(indented, "T1", false, { type: "list.bullet" })).toContain('<w:tab w:val="left" w:pos="1800"/>')
	})

	it("stay where they show under an indent of the paragraph's own, the label where the list puts it", async () => {
		const pPr = await save("", "Tabbed", true, { type: "paragraph.indent", start: 400 })

		expect(pPr).toContain(`${CLEAR}<w:tab w:val="left" w:pos="2200"/>`)
		expect(pPr).toMatch(/<w:ind w:left="400"[^>]* w:hanging="360"/u)
	})

	it("stay where they show on a level the list style leaves out", async () => {
		expect(await save("", "Tabbed", true, { type: "list.indent" })).toContain(`${CLEAR}<w:tab w:val="left" w:pos="2200"/>`)
	})
})

describe("ODT writer: indents of a list paragraph whose level places its label from the style's margin", () => {
	const level = (index: number, space: number): string =>
		`<text:list-level-style-number text:level="${String(index)}" style:num-format="1"><style:list-level-properties text:space-before="${String(space)}pt" text:min-label-width="18pt"/></text:list-level-style-number>`
	const properties = (left: string, stops: string): string =>
		`<style:paragraph-properties${left === "" ? "" : ` fo:margin-left="${left}"`}><style:tab-stops>${stops}</style:tab-stops></style:paragraph-properties>`
	const COMMON =
		style("Tabbed", "Standard", properties("", stop("108pt"))) +
		style("Indented", "Standard", properties("14.4pt", stop("108pt"))) +
		style("Margin", "Standard", '<style:paragraph-properties fo:margin-left="14.4pt"/>') +
		style("Wide", "Standard", properties("30pt", stop("130pt")))
	const COLOURED = '<style:paragraph-properties fo:background-color="#ffff00"/>'
	// The indents and tab stops of the paragraph "a", at 720 of its list beside its style's margin, as the save reads back.
	const save = async (
		settings: string,
		common: string,
		automatic: string,
		later: boolean,
		command: DocxEditorCommand
	): Promise<string> => {
		const editing = await editOdt(
			odtBytes({
				styles: STYLES + COMMON,
				settings,
				automatic: `<text:list-style style:name="L1">${level(1, 18)}${level(2, 40)}</text:list-style>${automatic === "" ? "" : style("T1", common, automatic)}`,
				body: `<text:list text:style-name="L1"><text:list-item>${later ? "<text:p>x</text:p>" : ""}<text:p text:style-name="${automatic === "" ? common : "T1"}">a<text:tab/>b</text:p></text:list-item></text:list>`
			})
		)

		editing.session.dispatch(
			editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, paragraphAt(editing, later ? 1 : 0) + 1))
		)
		expect(await editing.editor.execute(command)).toBe(true)

		const xml = partText((await odtSource((await saveOdt(editing)).bytes)).translation, "word/document.xml")

		return /<w:p><w:pPr>((?:(?!<\/w:pPr>).)*)<\/w:pPr>(?:(?!<\/w:p>).)*>a</u.exec(xml)?.[1] ?? ""
	}
	const cases = [ABSOLUTE, RELATIVE].flatMap(settings =>
		["Tabbed", "Indented", "Margin"].flatMap(common =>
			(
				[
					["", "alone"],
					[COLOURED, "with a background"],
					[own(stop("90pt")), "with a tab stop"]
				] as const
			).map(
				([automatic, name]) =>
					[
						`${common} ${name}, tab stops ${settings === RELATIVE ? "relative" : "absolute"}`,
						settings,
						common,
						automatic
					] as const
			)
		)
	)

	it.each(cases)("are the paragraph's own at the level's margin: %s", async (_name, settings, common, automatic) => {
		expect(await save(settings, common, automatic, false, { type: "paragraph.indent", start: 720 })).toContain('<w:ind w:left="720"')
	})

	// An item takes the place of the list or level it moves to: the new list's own, the level's beside the style's margin.
	it.each(cases)("stay under another style, in another list and at another level: %s", async (_name, settings, common, automatic) => {
		const left = common === "Tabbed" ? 720 : 1008

		for (const [later, command, expected] of [
			[false, { type: "style.apply", styleId: "Wide" }, left],
			[true, { type: "style.apply", styleId: "Wide" }, left],
			[false, { type: "style.modify", styleId: common, definition: { basedOn: "Wide" } }, left],
			[true, { type: "style.modify", styleId: common, definition: { basedOn: "Wide" } }, left],
			[false, { type: "list.bullet" }, undefined],
			[true, { type: "list.bullet" }, left],
			[false, { type: "list.indent" }, left + 440]
		] as const)
			expect(/<w:ind w:left="(\d+)"/u.exec(await save(settings, common, automatic, later, command))?.[1]).toBe(
				expected === undefined ? undefined : String(expected)
			)
	})
})

describe("ODT writer: indents of new paragraphs", () => {
	it("are each their own list's beside one indent of theirs, or none", async () => {
		const level = (index: number, indent: string): string =>
			`<text:list-style style:name="L${String(index)}"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:margin-left="36pt" fo:text-indent="${indent}"/></style:list-level-properties></text:list-level-style-number></text:list-style>`
		const item = (index: number, text: string): string =>
			`<text:list text:style-name="L${String(index)}"><text:list-item><text:p>${text}</text:p></text:list-item></text:list>`
		const editing = await editOdt(
			odtBytes({
				styles: STYLES,
				automatic: level(1, "-18pt") + level(2, "-30pt"),
				body: `<text:p>First</text:p><text:p>text one</text:p>${item(1, "item two")}${item(2, "item three")}`
			})
		)
		const { session, editor } = editing

		for (const index of [1, 3, 5]) {
			session.dispatch(session.state.tr.split(paragraphAt(editing, index) + 6))
			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(editing, index + 1) + 1)))
			expect(await editor.execute({ type: "paragraph.indent", start: 1200 } as DocxEditorCommand)).toBe(true)
		}

		const content = await zipPartText((await saveOdt(editing)).bytes)
		const indents = [...content.matchAll(/<text:p text:style-name="([^"]+)">(?:one|two|three)</gu)].map(([, name = ""]) =>
			new RegExp(`style:name="${name}" .*?fo:margin-left="([^"]*)"(?:(?!/?>).)*?(?: fo:text-indent="([^"]*)")?/?>`, "u")
				.exec(content)
				?.slice(1)
		)

		expect(indents.map(indent => indent?.[0])).toEqual(["60pt", "60pt", "60pt"])
		expect(indents.map(indent => Number.parseFloat(indent?.[1] ?? "0"))).toEqual([0, -18, -30])
	})
})
