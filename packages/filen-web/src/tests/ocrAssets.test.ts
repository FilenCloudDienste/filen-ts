import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SUPPORTED_LANGUAGES } from "@filen/shared/languages"
import { OCR_ENGINE_VARIANTS as OFFICE_VARIANTS } from "@filen/office/dom/pdfedit/ocr"
import { OCR_LANGUAGES, OCR_LANGUAGE_OF_UI, defaultOcrLanguages } from "@/features/pdf/ocr/languages"

// The text recognition assets: every language the app offers is pinned and served, the engine builds the worker
// picks from exist, and the virtual module names them under hashed URLs in a build.

const { OCR_ENGINE_VARIANTS, ocrAssets } = await import("../../vite/ocr-assets-plugin")
const { downloadTessdata, readTessdataManifest, tessdataUrl } = await import("../../vite/ocr-tessdata")

const CORE_DIR = dirname(createRequire(import.meta.url).resolve("tesseract.js-core/package.json"))

async function loaded(id: string, emit = true): Promise<string> {
	const load = ocrAssets({ emit }).load

	if (typeof load !== "function") throw new Error("plugin load hook missing")

	return String(await Reflect.apply(load, {}, [`\0${id}`]))
}

async function served(): Promise<unknown> {
	const source = await loaded("virtual:ocr-assets")
	const json = /^export const OCR_ASSETS = Object\.freeze\((.*)\)\n$/s.exec(source)?.[1]

	if (json === undefined) throw new Error(`unexpected module: ${source.slice(0, 80)}`)

	return JSON.parse(json)
}

describe("OCR assets", () => {
	const manifest = readTessdataManifest()

	it("pins exactly the languages the app offers, every UI language's among them", () => {
		expect(manifest.languages.map(language => language.code)).toEqual([...OCR_LANGUAGES])

		for (const ui of SUPPORTED_LANGUAGES) expect(OCR_LANGUAGES).toContain(OCR_LANGUAGE_OF_UI[ui])

		for (const extra of ["chi_sim", "chi_tra", "jpn", "kor", "ara", "heb", "hin", "rus"]) expect(OCR_LANGUAGES).toContain(extra)

		expect(defaultOcrLanguages("de")).toEqual(["deu", "eng"])
		expect(defaultOcrLanguages("en")).toEqual(["eng"])
	})

	it("pins one upstream commit with a size, hash and download size per model", () => {
		expect(manifest.commit).toMatch(/^[0-9a-f]{40}$/)
		expect(manifest.repository).toBe("https://github.com/tesseract-ocr/tessdata_fast")

		for (const language of manifest.languages) {
			expect(language.file).toBe(`${language.code}.traineddata`)
			expect(language.sha256).toMatch(/^[0-9a-f]{64}$/)
			expect(language.gzipBytes).toBeGreaterThan(0)
			expect(language.gzipBytes).toBeLessThan(language.bytes)
		}
	})

	it("offers the engine builds the worker picks from, best first", () => {
		expect([...OCR_ENGINE_VARIANTS]).toEqual([...OFFICE_VARIANTS])

		for (const variant of OCR_ENGINE_VARIANTS) {
			expect(existsSync(join(CORE_DIR, `tesseract-core-${variant}.wasm`))).toBe(true)
			expect(readFileSync(join(CORE_DIR, `tesseract-core-${variant}.js`), "utf8").startsWith("var TesseractCore=")).toBe(true)
		}
	})

	it("names hashed URLs under /assets/ocr/", async () => {
		const assets = await served()
		const engines = Object.fromEntries(
			OCR_ENGINE_VARIANTS.map(variant => [
				variant,
				{ wasm: expect.stringMatching(new RegExp(`^/assets/ocr/tesseract-core-${variant}-[0-9a-f]{8}\\.wasm$`)) as unknown }
			])
		)
		const languages = Object.fromEntries(
			manifest.languages.map(language => [
				language.code,
				{
					url: `/assets/ocr/${language.code}.traineddata-${language.sha256.slice(0, 8)}.bin`,
					bytes: language.bytes,
					sha256: language.sha256,
					transferBytes: language.gzipBytes
				}
			])
		)

		expect(assets).toEqual({ engines, languages })
	})

	it("wraps each build's glue alone as a factory module, in the worker's own instance too", async () => {
		for (const variant of OCR_ENGINE_VARIANTS) {
			const source = await loaded(`virtual:ocr-engine/${variant}`, false)

			expect(source).toMatch(/^export const OCR_ENGINE_FACTORY = \(\(\) => \{\nvar TesseractCore=/)
			expect(source.match(/var TesseractCore=/g)).toHaveLength(1)
			expect(source).toContain(readFileSync(join(CORE_DIR, `tesseract-core-${variant}.js`), "utf8"))
		}

		expect(await loaded("virtual:ocr-engine/unknown", false)).toBe("null")
	})
})

// Every build without a cache downloads the models, so one busy answer or dropped connection must not fail it.
describe("the model download", () => {
	const COMMIT = "0".repeat(40)
	const fetchMock = vi.fn<typeof fetch>()

	async function download(): Promise<Uint8Array> {
		vi.useFakeTimers()
		vi.stubGlobal("fetch", fetchMock)

		const result = downloadTessdata(COMMIT, "eng.traineddata")

		// Handled before the timers run: a refusal may settle while they do.
		result.catch(() => undefined)
		await vi.runAllTimersAsync()

		return result
	}

	afterEach(() => {
		vi.useRealTimers()
		vi.unstubAllGlobals()
		fetchMock.mockReset()
	})

	it("asks again after a busy answer and a dropped connection", async () => {
		fetchMock
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockRejectedValueOnce(new TypeError("fetch failed"))
			.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3])))

		expect([...(await download())]).toEqual([1, 2, 3])
		expect(fetchMock.mock.calls).toEqual(Array.from({ length: 3 }, () => [tessdataUrl(COMMIT, "eng.traineddata")]))
	})

	it("fails with the last answer once the host stays busy, and at once for a missing file", async () => {
		fetchMock.mockImplementation(() => Promise.resolve(new Response(null, { status: 503 })))

		await expect(download()).rejects.toThrow("tessdata eng.traineddata: HTTP 503")
		expect(fetchMock).toHaveBeenCalledTimes(4)

		fetchMock.mockReset()
		fetchMock.mockImplementation(() => Promise.resolve(new Response(null, { status: 404 })))

		await expect(download()).rejects.toThrow("tessdata eng.traineddata: HTTP 404")
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})
})
