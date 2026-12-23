import { describe, it, expect, vi } from "vitest"
import { encodeDocument, loadDocument, normalizeLineBreaks, type LoadedDocument } from "@/components/textEditor/documentFile"
import { bytesToBase64 } from "@/lib/rangeTransfer"

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

// A save must change only what was edited: the bytes of every untouched part of the file stay as they were.

function readerOver(bytes: Uint8Array) {
	return vi.fn(async (offset: number, length: number) => bytesToBase64(bytes.subarray(offset, offset + length)))
}

function load(bytes: Uint8Array, languageHint: string | null = "en-US") {
	return loadDocument(readerOver(bytes), bytes.byteLength, { isCancelled: () => false, languageHint })
}

async function loadText(bytes: Uint8Array, languageHint?: string): Promise<LoadedDocument> {
	const loaded = await load(bytes, languageHint)

	if (loaded === null || loaded === "notText") {
		throw new Error("not loaded")
	}

	return loaded
}

function utf8(text: string): Uint8Array {
	return new TextEncoder().encode(text)
}

// Every char code must be below 0x100.
function latin1(text: string): Uint8Array {
	return Uint8Array.from(text, char => char.charCodeAt(0))
}

function utf16le(text: string): Uint8Array {
	return Uint8Array.from([...text].flatMap(char => [char.charCodeAt(0) & 0xff, char.charCodeAt(0) >> 8]))
}

const GERMAN = "Größe und Straße für ältere Bücher, überall schön"

describe("loadDocument", () => {
	it("reads UTF-8 in one pass, editable", async () => {
		const bytes = utf8("caf\u00e9 \u{1f600}\n")
		const read = readerOver(bytes)
		const loaded = await loadDocument(read, bytes.byteLength, { isCancelled: () => false, languageHint: null })

		expect(loaded).toEqual({
			text: "caf\u00e9 \u{1f600}\n",
			format: { encoding: "utf-8", bom: false, lineEnding: "lf" },
			editable: true
		})
		expect(read).toHaveBeenCalledTimes(1)
	})

	it("loads an empty file", async () => {
		expect(await load(new Uint8Array(0))).toEqual({
			text: "",
			format: { encoding: "utf-8", bom: false, lineEnding: "lf" },
			editable: true
		})
	})

	it("reads a legacy file with the language's codepage instead of replacement characters", async () => {
		expect(await loadText(latin1(GERMAN), "de-DE")).toMatchObject({
			text: GERMAN,
			format: { encoding: "windows-1252" },
			editable: true
		})
		expect(await loadText(Uint8Array.of(0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2), "ru-RU")).toMatchObject({
			text: "\u041f\u0440\u0438\u0432\u0435\u0442",
			format: { encoding: "windows-1251" }
		})
	})

	it("opens a file it could not write back as it was read-only", async () => {
		// UTF-8 with one stray byte: the byte is lost to U+FFFD.
		const damaged = Uint8Array.of(...utf8("Gr\u00f6\u00dfe und Stra\u00dfe"), 0xff, ...utf8(" f\u00fcr \u00e4ltere B\u00fccher"))

		expect(await loadText(damaged)).toMatchObject({ editable: false })
		// Shift JIS is read, never written.
		expect(await loadText(Uint8Array.of(0x93, 0xfa, 0x96, 0x7b), "ja-JP")).toMatchObject({ text: "\u65e5\u672c", editable: false })
	})

	it("refuses binary content", async () => {
		expect(await load(Uint8Array.of(0x00, 0x05, 0x16, 0x07, 0x61))).toBe("notText")
		expect(await load(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d))).toBe("notText")
		// A NUL past the part of the file that is probed.
		expect(await load(Uint8Array.of(0xe9, ...new Uint8Array(9000).fill(0x61), 0x00))).toBe("notText")
	})

	it("passes a failed read on, and is null once cancelled", async () => {
		const failing = async () => {
			throw new Error("gone")
		}

		await expect(loadDocument(failing, 4, { isCancelled: () => false, languageHint: null })).rejects.toThrow("gone")
		expect(await loadDocument(readerOver(utf8("abcd")), 4, { isCancelled: () => true, languageHint: null })).toBeNull()
	})
})

describe("saving a loaded document", () => {
	it.each([
		["LF", utf8("one\ntwo\n")],
		["CRLF", utf8("one\r\ntwo\r\n\r\nlast")],
		["classic Mac CR", utf8("one\rtwo\r")],
		["CRLF with a UTF-8 mark", utf8("\ufeffname,value\r\n\u00e4,1\r\n")],
		["windows-1252 with CRLF", latin1(`${GERMAN}\r\n`)],
		["UTF-16 LE with a mark", Uint8Array.of(0xff, 0xfe, ...utf16le("Gr\u00f6\u00dfe\r\nzwei"))],
		["an empty file", new Uint8Array(0)]
	])("writes an untouched file back byte for byte: %s", async (_name, bytes) => {
		const { text, format } = await loadText(bytes)

		expect(text).not.toMatch(/\r|\ufeff/)
		expect(encodeDocument(text, format)).toEqual({ bytes })
	})

	it("changes only the edited part", async () => {
		const { text, format } = await loadText(utf8("\ufeffone\r\ntwo\r\n"))

		expect(encodeDocument(text.replace("two", "2\nthree"), format)).toEqual({ bytes: utf8("\ufeffone\r\n2\r\nthree\r\n") })
	})

	it("reports a character the file's encoding cannot hold instead of replacing it", async () => {
		const { format } = await loadText(latin1(`${GERMAN}\r\n`))

		expect(encodeDocument("a\nb \u4e2d", format)).toEqual({ unencodable: { line: 2, column: 3, char: "\u4e2d" } })
	})
})

describe("normalizeLineBreaks", () => {
	it("breaks lines where the editor does", () => {
		expect(normalizeLineBreaks("a\r\nb\rc\nd\r\r\n")).toBe("a\nb\nc\nd\n\n")
	})
})
