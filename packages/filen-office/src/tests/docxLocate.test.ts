import { expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { DocxEngine } from "@filen/office/dom/docx"
import { buildDocx, p } from "./docxSynthetic"
import { engineServices } from "./engineFixtures"

const mark = (id: number, name: string): string => `<w:bookmarkStart w:id="${id}" w:name="${name}"/><w:bookmarkEnd w:id="${id}"/>`

it.each([true, false])("locates a bookmark between blocks and one named in another case (model held: %s)", async retain => {
	const engine = new DocxEngine(
		bytesSource(
			buildDocx({
				body:
					p("One") +
					mark(1, "AtBody") +
					p("Two") +
					mark(2, "AtTable") +
					'<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc>' +
					p("Three") +
					"</w:tc></w:tr></w:tbl>" +
					p("Four")
			})
		),
		engineServices(),
		() => undefined,
		{ retain }
	)

	await engine.run()

	const y = async (anchor: string): Promise<number> => (await engine.locate(anchor))?.y ?? -1

	expect(await y("AtBody")).toBeGreaterThan(0)
	expect(await y("AtTable")).toBeGreaterThan(await y("AtBody"))
	expect(await y("atbody")).toBe(await y("AtBody"))
	expect(await engine.locate("nowhere")).toBeNull()
	engine.close()
})
