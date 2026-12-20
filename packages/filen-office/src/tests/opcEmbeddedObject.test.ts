import { zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { cfbBytes } from "@filen/office/core/cfb"
import { bytesSource, embeddedFile, embeddedFileName, embeddedObjects, OpcPackage } from "@filen/office/core/opc"
import { budget, cpuMs } from "./timing"

const ascii = (text: string) => new TextEncoder().encode(text)

function concat(parts: readonly Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
	let at = 0

	for (const part of parts) {
		out.set(part, at)
		at += part.length
	}

	return out
}

function u16(value: number): Uint8Array {
	return new Uint8Array([value & 0xff, value >>> 8])
}

function u32(value: number): Uint8Array {
	const out = new Uint8Array(4)

	new DataView(out.buffer).setUint32(0, value, true)

	return out
}

function cString(text: string): Uint8Array {
	return concat([ascii(text), new Uint8Array(1)])
}

function unicode(text: string): Uint8Array {
	const out = new Uint8Array(text.length * 2)

	for (let k = 0; k < text.length; k++) new DataView(out.buffer).setUint16(k * 2, text.charCodeAt(k), true)

	return concat([u32(text.length), out])
}

// An OLE 1.0 Package object's native data as Office writes it.
function ole10Native(options: { label: string; path: string; data: Uint8Array; marker?: number; unicodePath?: string }): Uint8Array {
	const temp = cString("C:\\Temp\\x")
	const body = concat([
		u16(2),
		cString(options.label),
		cString(options.path),
		u16(0),
		u16(options.marker ?? 3),
		u32(temp.length),
		temp,
		u32(options.data.length),
		options.data,
		...(options.unicodePath === undefined ? [] : [unicode("C:\\Temp\\x"), unicode(options.label), unicode(options.unicodePath)])
	])

	return concat([u32(body.length), body])
}

function compObj(progId: string): Uint8Array {
	const userType = cString("Package")

	return concat([new Uint8Array(28), u32(userType.length), userType, u32(0), u32(progId.length + 1), cString(progId)])
}

async function packageStorage(native: Uint8Array, progId = "Package"): Promise<Uint8Array> {
	return cfbBytes([
		{ path: ["\u0001CompObj"], bytes: compObj(progId) },
		{ path: ["\u0001Ole10Native"], bytes: native }
	])
}

describe("embedded object files", () => {
	it("takes only the last segment of a stored name and drops reserved characters", () => {
		expect(embeddedFileName("C:\\Users\\someone\\Desktop\\report.pdf")).toBe("report.pdf")
		expect(embeddedFileName("../../etc/passwd")).toBe("passwd")
		expect(embeddedFileName("/word/embeddings/oleObject1.bin")).toBe("oleObject1.bin")
		expect(embeddedFileName("a\u0000b:c.txt")).toBe("a_b_c.txt")
		expect(embeddedFileName("..")).toBe("")
		expect(embeddedFileName(" .hidden. ")).toBe("hidden")
		expect(embeddedFileName(`${"x".repeat(400)}.xlsx`)).toBe(`${"x".repeat(250)}.xlsx`)
	})

	it("caps a name at 255 UTF-8 bytes, cutting an extension that leaves no room and never leaving a leading dot", () => {
		const bytes = (name: string) => new TextEncoder().encode(name).length
		const longBoth = embeddedFileName(`${"s".repeat(400)}.${"y".repeat(300)}`)

		expect(bytes(longBoth)).toBeLessThanOrEqual(255)
		expect(longBoth).toBe("s".repeat(255))

		const longExt = embeddedFileName(`ab.${"y".repeat(300)}`)

		expect(longExt).toBe(`ab.${"y".repeat(252)}`)
		expect(longExt.startsWith(".")).toBe(false)

		const cjk = embeddedFileName(`${"文".repeat(300)}.pdf`)

		expect(cjk).toBe(`${"文".repeat(83)}.pdf`)
		expect(bytes(cjk)).toBeLessThanOrEqual(255)
		// A four-byte character is never split.
		expect(embeddedFileName(`${"😀".repeat(100)}.txt`)).toBe(`${"😀".repeat(62)}.txt`)
		expect(embeddedFileName(`${"a".repeat(248)}. .  ${"b".repeat(10)}.docx`)).toBe(`${"a".repeat(248)}.docx`)
	})

	it("replaces bidi and invisible format characters but keeps joiners", () => {
		const spoofed = embeddedFileName("invoice\u202efdp.exe")

		expect(spoofed).toBe("invoice_fdp.exe")

		for (const char of [
			"\u200e",
			"\u200f",
			"\u202a",
			"\u202b",
			"\u202c",
			"\u202d",
			"\u2066",
			"\u2067",
			"\u2068",
			"\u2069",
			"\u200b",
			"\ufeff",
			"\u061c"
		]) {
			expect(embeddedFileName(`a${char}b.txt`)).toBe("a_b.txt")
		}

		expect(embeddedFileName("\u202e")).toBe("")
		expect(embeddedFileName("👨\u200d👩\u200d👧.png")).toBe("👨\u200d👩\u200d👧.png")
	})

	it("suffixes Windows reserved device names", () => {
		expect(embeddedFileName("CON")).toBe("CON_")
		expect(embeddedFileName("nul.txt")).toBe("nul_.txt")
		expect(embeddedFileName("Aux.tar.gz")).toBe("Aux_.tar.gz")
		expect(embeddedFileName("com1.log")).toBe("com1_.log")
		expect(embeddedFileName("LPT9")).toBe("LPT9_")
		expect(embeddedFileName("C:\\dir\\prn.doc")).toBe("prn_.doc")
		expect(embeddedFileName("console.txt")).toBe("console.txt")
		expect(embeddedFileName("com10.txt")).toBe("com10.txt")
		expect(embeddedFileName("nullable")).toBe("nullable")
	})

	it("suffixes a device name the 255-byte cut creates, within the cap", () => {
		const ext = `.${"y".repeat(251)}`

		for (const stored of [`conX${ext}`, `aux ${"z".repeat(10)}${ext}`, `con${ext}`, `nul${"u".repeat(300)}${ext}`]) {
			const name = embeddedFileName(stored)

			expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(255)
			expect(name).not.toMatch(/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|$)/iu)
		}

		expect(embeddedFileName(`conX${ext}`)).toBe(`co${ext}`)
		expect(embeddedFileName(`aux ${"z".repeat(10)}${ext}`)).toBe(`au${ext}`)
		expect(embeddedFileName(`con${ext}`)).toBe(`co${ext}`)
		expect(embeddedFileName(`nul.${"y".repeat(250)}`)).toBe(`nul_.${"y".repeat(250)}`)
	})

	it("cleans a name with a long run of dots and spaces in linear time", { timeout: 60_000 }, async () => {
		// The cleaning's own CPU time (the storage is built first), least of three runs: four times the run may cost
		// about four times the time, never the sixteen a quadratic scan takes.
		const cost = async (length: number): Promise<number> => {
			const run = " .".repeat(length)
			const storage = await packageStorage(ole10Native({ label: `a${run}b`, path: `C:\\setup.exe${run}`, data: ascii("MZ") }))
			let least = Infinity

			for (let pass = 0; pass < 3; pass++) {
				const started = cpuMs()
				const short = embeddedFileName(`a${run}b.txt`)
				const middle = embeddedFileName(`${run}x${run}`)
				const found = await embeddedFile("/word/embeddings/oleObject1.bin", storage)

				least = Math.min(least, cpuMs() - started)

				expect(short).toBe("a.txt")
				expect(middle).toBe("x")
				expect(found?.executable).toBe(true)
			}

			return least
		}
		const small = await cost(50_000)
		const large = await cost(200_000)

		expect(large).toBeLessThan(Math.max(small, 25) * 8)
		expect(large).toBeLessThan(budget(2000))
	})

	it("lists a package's embedded objects, leaving out chart data, external targets and parts holding nothing", async () => {
		const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
		const rels = (items: string) =>
			ascii(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items}</Relationships>`)
		const attached = await packageStorage(ole10Native({ label: "quote.pdf", path: "C:\\x\\quote.pdf", data: ascii("%PDF-1.7") }))
		const workbook = zipSync({ "xl/workbook.xml": ascii("<workbook/>") })
		const bytes = zipSync({
			"[Content_Types].xml": ascii(
				'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
					'<Override PartName="/word/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/></Types>'
			),
			"word/document.xml": ascii("<document/>"),
			"word/_rels/document.xml.rels": rels(
				`<Relationship Id="rId1" Type="${R}/oleObject" Target="embeddings/oleObject1.bin"/>` +
					`<Relationship Id="rId2" Type="${R}/package" Target="embeddings/Book.xlsx"/>` +
					`<Relationship Id="rId3" Type="${R}/oleObject" Target="embeddings/oleObject1.bin"/>` +
					`<Relationship Id="rId4" Type="${R}/oleObject" Target="file:///C:/linked.xlsx" TargetMode="External"/>` +
					`<Relationship Id="rId5" Type="${R}/oleObject" Target="embeddings/oleObject2.bin"/>` +
					`<Relationship Id="rId6" Type="${R}/image" Target="media/image1.png"/>`
			),
			"word/charts/chart1.xml": ascii("<chart/>"),
			"word/charts/_rels/chart1.xml.rels": rels(`<Relationship Id="rId1" Type="${R}/package" Target="../embeddings/Data.xlsx"/>`),
			"word/embeddings/oleObject1.bin": attached,
			"word/embeddings/Book.xlsx": workbook,
			"word/embeddings/Data.xlsx": workbook,
			"word/embeddings/oleObject2.bin": ascii("unknown"),
			"word/media/image1.png": new Uint8Array(8)
		})
		const pkg = await OpcPackage.open(bytesSource(bytes))
		const found = await embeddedObjects(pkg)

		expect(found).toEqual([
			{ part: "word/embeddings/oleObject1.bin", name: "quote.pdf", executable: false },
			{ part: "word/embeddings/Book.xlsx", name: "Book.xlsx", executable: false }
		])
		expect((await embeddedFile(found[0]?.part ?? "", await pkg.read(found[0]?.part ?? "")))?.bytes).toEqual(ascii("%PDF-1.7"))
	})

	it("hands out an embedded OOXML package part as itself", async () => {
		const bytes = zipSync({ "[Content_Types].xml": ascii("<Types/>"), "xl/workbook.xml": ascii("<workbook/>") })
		const found = await embeddedFile("/word/embeddings/Microsoft_Excel_Worksheet.xlsx", bytes)

		expect(found?.name).toBe("Microsoft_Excel_Worksheet.xlsx")
		expect(found?.bytes).toBe(bytes)
		expect(found?.executable).toBe(false)
	})

	it("extracts a Package object's file by its basename, never its stored path", async () => {
		const data = ascii("%PDF-1.7 attached")
		const storage = await packageStorage(
			ole10Native({
				label: "quote.pdf",
				path: "C:\\Users\\someone\\Documents\\quote.pdf",
				data,
				unicodePath: "D:\\Ångström\\quote.pdf"
			})
		)
		const found = await embeddedFile("/word/embeddings/oleObject1.bin", storage, "Package")

		expect(found?.name).toBe("quote.pdf")
		expect(found?.bytes).toEqual(data)
		expect(found?.executable).toBe(false)
	})

	it("reads the ProgID from CompObj when the shape gives none, and works without the UTF-16 names", async () => {
		const data = ascii("hello")
		const found = await embeddedFile(
			"/ppt/embeddings/oleObject2.bin",
			await packageStorage(ole10Native({ label: "notes.txt", path: "C:\\notes.txt", data }))
		)

		expect(found?.name).toBe("notes.txt")
		expect(found?.bytes).toEqual(data)
	})

	it("flags an executable or script attachment, also behind a disguised label", async () => {
		const exe = await embeddedFile(
			"/word/embeddings/oleObject1.bin",
			await packageStorage(ole10Native({ label: "invoice.pdf", path: "C:\\x\\invoice.pdf.exe", data: ascii("MZ") }))
		)

		expect(exe?.name).toBe("invoice.pdf.exe")
		expect(exe?.executable).toBe(true)

		for (const name of ["run.js", "a.vbs", "b.hta", "c.lnk", "d.scr", "e.bat", "f.ps1"]) {
			const found = await embeddedFile(
				"/word/embeddings/oleObject1.bin",
				await packageStorage(ole10Native({ label: name, path: `C:\\${name}`, data: ascii("x") }))
			)

			expect(found?.executable).toBe(true)
		}
	})

	it("never hands out a linked Package or an OLE 1.0 object's native data", async () => {
		const linked = await packageStorage(
			ole10Native({ label: "a.txt", path: "\\\\server\\share\\a.txt", data: new Uint8Array(0), marker: 1 })
		)

		expect(await embeddedFile("/word/embeddings/oleObject1.bin", linked)).toBeUndefined()

		const equation = await packageStorage(concat([u32(4), ascii("data")]), "Equation.3")

		expect(await embeddedFile("/word/embeddings/oleObject1.bin", equation, "Equation.3")).toBeUndefined()
	})

	it("refuses a Package whose stated sizes run past the stream", async () => {
		const native = ole10Native({ label: "a.txt", path: "C:\\a.txt", data: ascii("abc") })
		const view = new DataView(native.buffer)

		// The data size field sits right before the data.
		view.setUint32(native.length - 7, 0x7fffffff, true)

		expect(await embeddedFile("/word/embeddings/oleObject1.bin", await packageStorage(native))).toBeUndefined()
	})

	it("names an OOXML package held in a storage's Package stream by its parts, the ProgID only when they tell nothing", async () => {
		const workbook = zipSync({ "xl/workbook.xml": ascii("<workbook/>"), "xl/vbaProject.bin": new Uint8Array(4) })
		const storage = await cfbBytes([{ path: ["Package"], bytes: workbook }])

		// Macro content keeps its macro-enabled extension whatever the shape claims.
		expect((await embeddedFile("/word/embeddings/oleObject3.bin", storage, "Excel.Sheet.12"))?.name).toBe("oleObject3.xlsm")
		expect((await embeddedFile("/word/embeddings/oleObject3.bin", storage))?.name).toBe("oleObject3.xlsm")
		expect((await embeddedFile("/word/embeddings/oleObject3.bin", storage))?.bytes).toEqual(workbook)

		const bare = await cfbBytes([{ path: ["Package"], bytes: zipSync({ "other.xml": ascii("<x/>") }) }])

		expect((await embeddedFile("/word/embeddings/oleObject5.bin", bare, "Word.Document.12"))?.name).toBe("oleObject5.docx")
		expect((await embeddedFile("/word/embeddings/oleObject5.bin", bare))?.name).toBe("oleObject5.zip")
	})

	it("treats a blank ProgID as none and falls back to CompObj", async () => {
		const data = ascii("hello")
		const storage = await packageStorage(ole10Native({ label: "notes.txt", path: "C:\\notes.txt", data }))

		for (const progId of ["", "  "]) {
			const found = await embeddedFile("/word/embeddings/oleObject1.bin", storage, progId)

			expect(found?.name).toBe("notes.txt")
			expect(found?.bytes).toEqual(data)
		}
	})

	it("hands out an Acrobat PDF and a binary document storage", async () => {
		const pdf = ascii("%PDF-1.4\n%%EOF")
		const acrobat = await cfbBytes([{ path: ["CONTENTS"], bytes: pdf }])

		expect(await embeddedFile("/xl/embeddings/oleObject1.bin", acrobat, "AcroExch.Document.DC")).toEqual({
			name: "oleObject1.pdf",
			bytes: pdf,
			executable: false
		})

		const workbook = await cfbBytes([{ path: ["Workbook"], bytes: new Uint8Array(600) }])
		const found = await embeddedFile("/word/embeddings/oleObject4.bin", workbook, "Excel.Sheet.8")

		expect(found?.name).toBe("oleObject4.xls")
		expect(found?.bytes).toBe(workbook)
	})

	it("hands out nothing for a damaged or unknown part", async () => {
		expect(
			await embeddedFile("/word/embeddings/oleObject1.bin", new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 1, 2]))
		).toBeUndefined()
		expect(await embeddedFile("/word/embeddings/oleObject1.bin", ascii("plain"))).toBeUndefined()
		expect(
			await embeddedFile("/word/embeddings/oleObject1.bin", await cfbBytes([{ path: ["Other"], bytes: ascii("x") }]))
		).toBeUndefined()
	})
})
