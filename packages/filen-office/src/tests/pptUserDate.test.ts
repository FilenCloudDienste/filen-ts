import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { pptToPptx } from "../core/ppt/toPptx"
import { CORPUS_DIR } from "./corpusDir"
import { buildPpt, concat, container, record, u16, u32 } from "./pptFixtures"

// A deck whose headers and footers say the date is a fixed one (HeadersFootersAtom fHasUserDate, [MS-PPT] §2.4.15.2)
// shows that text, never today's date: its date placeholder is written as the text (here none: the deck has no
// UserDateAtom), not as an a:fld PowerPoint updates on open.

const FILE = join(CORPUS_DIR, "ppt/tika__testPPT.ppt")

describe("a .ppt with a fixed date", () => {
	it.skipIf(!existsSync(FILE))("writes the date as fixed text, no date field", async () => {
		const converted = await pptToPptx(bytesSource(new Uint8Array(readFileSync(FILE))))

		if (converted.kind !== "converted") throw new Error(JSON.stringify(converted))

		for (const name of ["ppt/slideMasters/slideMaster1.xml", "ppt/slides/slide1.xml"]) {
			const xml = new TextDecoder().decode(await converted.pptx.read(name))

			expect(xml, name).not.toMatch(/<a:fld [^>]*type="datetime/u)
			expect(xml, name).toContain('<p:ph type="dt"')
		}
	})
})

describe("a .ppt whose header and footer date is today's", () => {
	// The deck's HeadersFooters (§2.4.15.1) with fHasDate and fHasTodayDate, and a master date placeholder of a generic
	// date (§2.9.52), shown on the slide.
	async function dateField(formatId: number, flags = 0x1 | 0x2): Promise<string | undefined> {
		const { bytes } = await buildPpt({
			slides: [{ shapes: [] }],
			masterShapes: [
				{
					text: "*",
					textRecords: [record(0x0ff8, u32(0))],
					placeholder: { type: 7, position: 2 },
					anchor: [3900, 300, 1500, 4200]
				}
			],
			documentRecords: [container(0x0fd9, [record(0x0fda, concat(u16(formatId), u16(flags)))], 3)]
		})
		const converted = await pptToPptx(bytesSource(bytes))

		if (converted.kind !== "converted") throw new Error(converted.reason)

		const xml = new TextDecoder().decode(await converted.pptx.read("ppt/slides/slide1.xml"))

		return /<a:fld [^>]*type="(datetime\d*)"/u.exec(xml)?.[1]
	}

	it("keeps the format the deck chose, within the thirteen the format has", async () => {
		expect(await dateField(8)).toBe("datetime9")
		expect(await dateField(12)).toBe("datetime13")
		expect(await dateField(13)).toBe("datetime1")
		// A fixed date's format says nothing.
		expect(await dateField(8, 0x1)).toBe("datetime1")
	})
})
