import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as mupdf from "mupdf"
import { FALLBACK_FAMILIES } from "../../core/pdfwrite/fonts/faces.generated"
import type { MupdfModule } from "../../dom/pdfedit/protocol"
import {
	editFontFamily,
	hanFamily,
	installEditFontHook,
	readFontFamily,
	SCRIPT_FAMILY,
	type ReadFontSource
} from "../../dom/pdfedit/readFonts"
import { addFormField } from "../../dom/pdfedit/formDesign"
import { setFieldValue } from "../../dom/pdfedit/fillSign"
import { localEngine, stopLocalEngines } from "./localEngine"
import { makeEpub } from "./readFixtures"

afterEach(stopLocalEngines)

const ASSETS = new URL("../../../assets/fonts/", import.meta.url)
const LAYOUT = { width: 400, height: 600, em: 11 }

function nodeFonts(fetched: string[]): ReadFontSource {
	return {
		fetchSync: file => {
			fetched.push(file)

			return new Uint8Array(readFileSync(new URL(file, ASSETS)))
		}
	}
}

describe("the read role's fallback faces", () => {
	it("maps every script MuPDF names to a bundled family, and every bundled text family is reached", () => {
		const ids = new Set(FALLBACK_FAMILIES.map(family => family.id))

		for (const id of Object.values(SCRIPT_FAMILY)) expect(ids.has(id)).toBe(true)

		const reached = new Set(Object.values(SCRIPT_FAMILY))
		const symbols = new Set(["noto-sans-symbols-2", "noto-sans-math"])

		for (const family of FALLBACK_FAMILIES) expect(reached.has(family.id) || symbols.has(family.id)).toBe(true)

		expect(readFontFamily("Latin", undefined)).toBeNull()
		expect(readFontFamily("toString", undefined)).toBeNull()
		expect(readFontFamily("JP", "zh-TW")?.id).toBe("noto-sans-jp")
	})

	it("picks the Han face for MuPDF's TC by the book's language, Simplified Chinese otherwise", () => {
		expect(hanFamily("ja")).toBe("noto-sans-jp")
		expect(hanFamily("ja-JP")).toBe("noto-sans-jp")
		expect(hanFamily("ko")).toBe("noto-sans-kr")
		expect(hanFamily("zh-Hant")).toBe("noto-sans-tc")
		expect(hanFamily("zh-TW")).toBe("noto-sans-tc")
		expect(hanFamily("zh_HK")).toBe("noto-sans-tc")
		expect(hanFamily("zh-Hant-MO")).toBe("noto-sans-tc")
		expect(hanFamily("zh-MO")).toBe("noto-sans-tc")
		expect(hanFamily("zh")).toBe("noto-sans-sc")
		expect(hanFamily("zh-CN")).toBe("noto-sans-sc")
		expect(hanFamily("en")).toBe("noto-sans-sc")
		expect(hanFamily(undefined)).toBe("noto-sans-sc")
		expect(readFontFamily("TC", "zh-TW")?.id).toBe("noto-sans-tc")
		expect(readFontFamily("TC", undefined)?.id).toBe("noto-sans-sc")
	})

	it("fetches the faces a book's text needs once each, and draws with them", async () => {
		const fetched: string[] = []
		const client = localEngine({ readFonts: nodeFonts(fetched) })

		await client.call("open", { bytes: makeEpub(), role: "read", format: "epub", layout: LAYOUT, maxImagePixels: 1e12 })

		const pages = await client.call("pages", { from: 0, count: 1000, generation: 0 })

		for (let page = 0; page < pages.length; page++)
			await client.call("render", { page, scale: 1, rotation: 0, tile: [0, 0, 400, 600], priority: "visible", generation: 0 })

		expect(fetched).toContain("noto/noto-sans-jp/NotoSansJP-Regular.ttf.gz")
		expect(fetched).toContain("noto/noto-sans-hebrew/NotoSansHebrew-Regular.ttf.gz")
		expect(new Set(fetched).size).toBe(fetched.length)
	})

	it("is installed by an open that succeeds and removed on close", async () => {
		const install = vi.fn(mupdf.installLoadFontFunction)
		const module: MupdfModule = { ...mupdf, installLoadFontFunction: install }
		const client = localEngine({ readFonts: nodeFonts([]) }, module)

		await expect(client.call("open", { bytes: new Uint8Array(8), role: "edit" })).rejects.toThrow()
		expect(install).not.toHaveBeenCalled()

		await client.call("open", { bytes: makeEpub(), role: "read", format: "epub", maxImagePixels: 1e12 })
		expect(install).toHaveBeenCalledOnce()

		await client.call("close", {})
		expect(install).toHaveBeenCalledTimes(2)
	})
})

describe("the edit role's fallback faces", () => {
	it("add Latin letters MuPDF's faces lack, and leave CJK text to MuPDF's own face", () => {
		expect(editFontFamily("Latin")?.id).toBe("arimo")
		expect(editFontFamily("Thai")?.id).toBe("noto-sans-thai")
		expect(editFontFamily("undefined")).toBeNull()
		for (const script of ["JP", "KR", "SC", "TC"]) expect(editFontFamily(script)).toBeNull()
	})

	it("asks for a face that failed once per edit, and again later", () => {
		const errors: string[] = []
		const fetched: string[] = []
		let now = 1000
		let offline = true
		const release = installEditFontHook(
			mupdf,
			{
				fetchSync: file => {
					if (offline) throw new Error("offline")

					return nodeFonts(fetched).fetchSync(file)
				},
				onError: file => errors.push(file)
			},
			() => now
		)
		const document = new mupdf.PDFDocument()

		document.insertPage(-1, document.addPage([0, 0, 400, 100], 0, document.newDictionary(), ""))

		const page = document.loadPage(0)
		const widget = addFormField(document, page, { kind: "text", rect: [20, 10, 300, 32], name: null, group: null, tooltip: "" })
		// The embedded faces a Lao text is drawn in.
		const faces = (text: string): string => {
			setFieldValue(document, page, 0, widget, { kind: "text", text })

			const [drawn] = page.getWidgets()

			return drawn?.getObject().get("AP", "N", "Resources", "Font").toString(true) ?? ""
		}

		const failed = faces("ສະບາຍດີ")

		expect(errors).toEqual(["noto/noto-sans-lao/NotoSansLao-Regular.ttf.gz"])

		offline = false
		expect(faces("ລາວ")).toBe(failed)
		expect(fetched).toEqual([])

		now += 60_000
		expect(faces("ສະບາຍດີ")).not.toBe(failed)
		expect(fetched).toEqual(["noto/noto-sans-lao/NotoSansLao-Regular.ttf.gz"])
		expect(errors).toHaveLength(1)

		release()
		page.destroy()
		document.destroy()
	})
})
