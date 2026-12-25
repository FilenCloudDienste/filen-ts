// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { RevisionView } from "../../core/docx/model/kinds"
import { paragraphStyle, storyDecorations } from "../../react/docx/reflow/decorate"
import { cssProperties } from "../cssProperties"
import { STYLES_PART, sessionOf } from "../docxEditFixtures"
import { GRADIENT, SHADOW } from "../docxTextEffectsFixtures"

describe("reflow font CSS on elements", () => {
	// The view divides a run's CSS among several elements: no element may start inside the name.
	it.each([
		["plain text", ""],
		["underlined text", '<w:u w:val="single"/>'],
		["filled, bordered text", '<w:bdr w:val="single" w:sz="4" w:space="0" w:color="FF0000"/><w:highlight w:val="yellow"/><w:strike/>'],
		["shadowed gradient text", `<w:u w:val="single"/><w:highlight w:val="yellow"/>${GRADIENT}${SHADOW}`]
	])("keeps font names that look like declarations inside their string on %s", async (_name, rPr) => {
		const names = ["text-decoration", "background", "border", "-webkit-background", "--fo-reflow-over"].map(
			property => `X; ${property}:none;position:fixed;inset:0;background:url(https://attacker.invalid/b); y`
		)
		const allowed =
			/^(?:line-height|font-(?:family|size|weight)|text-decoration-(?:line|style|color)|background-(?:color|image|clip)|-webkit-(?:background-clip|text-fill-color|text-stroke)|--fo-reflow-over|border|color|filter|text-(?:shadow|emphasis))$/

		for (const name of names) {
			const look = `<w:rPr><w:rFonts w:ascii="${name}" w:hAnsi="${name}"/><w:b/>${rPr}</w:rPr>`
			const session = await sessionOf({
				body:
					`<w:p><w:r>${look}<w:t>own</w:t></w:r><w:r>${look}<w:br w:type="page"/></w:r></w:p>` +
					'<w:p><w:pPr><w:pStyle w:val="Hostile"/></w:pPr><w:r><w:t>styled</w:t></w:r><w:r><w:br w:type="page"/></w:r><w:r><w:rPr><w:b w:val="0"/></w:rPr><w:t>reset</w:t></w:r></w:p>',
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }],
				parts: [STYLES_PART(`<w:style w:type="paragraph" w:styleId="Hostile"><w:name w:val="Hostile"/>${look}</w:style>`)]
			})
			const doc = session.state.doc
			const set = storyDecorations({
				session,
				doc,
				windows: undefined,
				starts: undefined,
				faces: () => undefined,
				facesVersion: 0,
				view: RevisionView.Markup,
				counters: undefined,
				marks: [],
				tables: () => undefined,
				codeShown: () => false,
				codeScan: undefined
			})
			const styles = [0, 1].map(k => paragraphStyle(session, doc.child(k), () => undefined).css)

			for (const decoration of set.find()) {
				const attrs: unknown = Reflect.get(Reflect.get(decoration, "type") as object, "attrs")
				const style: unknown = typeof attrs === "object" && attrs !== null ? Reflect.get(attrs, "style") : undefined

				if (typeof style === "string") styles.push(style)
			}

			const named = styles.filter(style => style.includes("X;"))

			expect(named.length).toBeGreaterThanOrEqual(3)

			for (const style of named) expect(style).toContain(`font-family: "${name}", `)
			for (const style of styles)
				expect(
					cssProperties(style).filter(property => !allowed.test(property)),
					style
				).toEqual([])
		}
	})
})
