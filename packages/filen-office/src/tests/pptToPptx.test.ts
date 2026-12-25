import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { constants, deflateSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import { bytesSource, memorySink } from "../core/opc/index"
import { pptToPptx } from "../core/ppt/toPptx"
import { openPptx } from "../core/pptx/package"
import { decryptionOf } from "../dom/encryption/legacyDecryption"
import { openEncryptedPackage } from "../dom/encryption/index"
import { isSealedOfficeFile } from "../dom/encryption/seal"
import { CORPUS_DIR } from "./corpusDir"
import { pptAsPptx } from "./pptConvertFixtures"
import { parseXml } from "../core/xml/index"
import { msoffcryptoPython } from "./encryption/oracles/msoffcrypto"
import { buildPpt, concat, container, cString, fontEntity, record, u16, u32 } from "./pptFixtures"
import { budget } from "./timing"

// Download as .pptx of a PowerPoint 97–2003 deck: the converted package written as a file, with the deck's transitions,
// animations, comments, movies, sounds and embedded objects in it; the same deck always gives the same bytes; an
// encrypted deck's copy is sealed as Agile under its password.

// A 1 × 1 PNG.
const PNG = Uint8Array.from(
	Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABc3UBGAAAAABJRU5ErkJggg==", "base64")
)
const STORAGE = Uint8Array.from({ length: 4096 }, (_, k) => (k * 31) % 251)

// SlideShowSlideInfoAtom: wipe right, advanced after 2 s, the collection's sound 3 played.
const TRANSITION = record(0x03f9, concat(u32(2000), u32(3), Uint8Array.of(2, 10), u16(0x1 | 0x10 | 0x400), Uint8Array.of(2, 0, 0, 0)))
// The "___PPT10" tag with one comment.
const COMMENTS = container(0x1388, [
	container(0x138a, [
		cString(0, "___PPT10"),
		record(
			0x138b,
			container(0x2ee0, [
				cString(0, "Ann"),
				cString(1, "Looks good"),
				cString(2, "A"),
				record(0x2ee1, concat(u32(1), ...[2020, 5, 1, 4, 10, 30, 0, 0].map(u16), u32(100), u32(200)))
			]),
			0,
			0
		)
	])
])
// An Office 97 build: fly in from the left on click.
const BUILD = container(0x1014, [
	record(
		0x0ff1,
		concat(Uint8Array.of(0, 0, 0, 0xfe, 0, 0x44, 0, 0), u32(0), u32(0), Uint8Array.of(1, 0, 0, 0, 1, 12, 0, 0, 0, 0, 0, 0)),
		0,
		1
	)
])

function deck(password?: string): Promise<{ readonly bytes: Uint8Array }> {
	return buildPpt({
		png: PNG,
		...(password === undefined ? {} : { password }),
		slides: [
			{
				shapes: [{ text: "Fly in", anchor: [100, 100, 2000, 600], clientData: [BUILD] }],
				records: [TRANSITION, COMMENTS]
			},
			{
				shapes: [
					{ picture: true, anchor: [100, 100, 1000, 800], clientData: [record(0x0bc1, u32(1))] },
					{ picture: true, oleShape: true, anchor: [1000, 100, 2000, 800], clientData: [record(0x0bc1, u32(2))] }
				]
			}
		],
		documentRecords: [
			container(0x0409, [
				container(0x1006, [container(0x1005, [record(0x1004, concat(u32(1), u32(0))), cString(0, "C:\\clips\\intro.avi")])]),
				container(0x0fcc, [
					record(0x0fcd, concat(u32(0), u32(0))),
					record(0x0fc3, concat(u32(1), u32(0), u32(2), u32(3), u32(100), u32(0))),
					cString(2, "Excel.Sheet.8")
				])
			]),
			container(
				0x07e4,
				[
					record(0x07e5, u32(3)),
					container(0x07e6, [
						cString(0, "Chime"),
						cString(1, ".wav"),
						cString(2, "3"),
						record(0x07e7, Uint8Array.of(82, 73, 70, 70))
					])
				],
				5
			)
		],
		objects: new Map([[100, record(0x1011, concat(u32(STORAGE.length), new Uint8Array(deflateSync(STORAGE))), 1)]])
	})
}

async function saveAs(source: Uint8Array, password?: string): Promise<Uint8Array> {
	const converted = await pptToPptx(bytesSource(source), password === undefined ? {} : { decryption: decryptionOf(password) })

	if (converted.kind !== "converted") throw new Error(converted.reason)

	const sink = memorySink()

	const written = await pptAsPptx(converted, sink, password === undefined ? {} : { password })

	converted.release()

	if ("reason" in written) throw new Error(written.reason)

	return sink.bytes()
}

async function partText(file: Uint8Array, name: string): Promise<string> {
	const opened = await openPptx(bytesSource(file))

	if (opened.kind !== "opened") throw new Error(opened.reason)

	return new TextDecoder().decode(await opened.parts.opc.read(name))
}

describe("ppt Download as .pptx", () => {
	it("keeps the fonts saved with the deck as the .pptx's embedded fonts, counting a blob no font can carry", async () => {
		// FontEmbedDataBlobs (recInstance: 0 regular, 1 bold): carried as they are, Embedded OpenType data.
		const regular = Uint8Array.from({ length: 300 }, (_, k) => k % 251)
		const bold = Uint8Array.from({ length: 200 }, (_, k) => (k * 7) % 251)
		const source = (
			await buildPpt({
				slides: [{ shapes: [] }],
				fontCollection: [
					fontEntity("Arial", 0),
					// GB2312 (134): written as CT_TextFont's signed byte, -122.
					fontEntity("Lato", 1, 134),
					record(0x0fb8, regular, 0),
					record(0x0fb8, bold, 1),
					// A second regular face of the same font: damaged, counted.
					record(0x0fb8, regular, 0),
					// A font saved with a face, then a second atom with the same index replacing it: the face counted.
					fontEntity("Gone", 2),
					record(0x0fb8, regular, 0),
					fontEntity("Arial", 2)
				]
			})
		).bytes
		const converted = await pptToPptx(bytesSource(source))

		if (converted.kind !== "converted") throw new Error(converted.reason)

		expect(converted.losses).toEqual([{ kind: "damagedContent", count: 2 }])

		const file = await saveAs(source)
		const opened = await openPptx(bytesSource(file))

		if (opened.kind !== "opened") throw new Error(opened.reason)

		expect(opened.deck.embeddedFonts).toEqual([
			{ typeface: "Lato", regular: "/ppt/fonts/font1.fntdata", bold: "/ppt/fonts/font2.fntdata", charset: -122, pitchFamily: 34 }
		])
		// Embedding stays on for the next save.
		expect(await partText(file, "ppt/presentation.xml")).toContain('embedTrueTypeFonts="1"')
		expect(await opened.parts.opc.read("ppt/fonts/font1.fntdata")).toEqual(regular)
		expect(await opened.parts.opc.read("ppt/fonts/font2.fntdata")).toEqual(bold)
		expect((await opened.parts.opc.contentTypes()).typeOf("ppt/fonts/font1.fntdata")).toBe("application/x-fontdata")
	})

	it("writes the deck with its transitions, animations, comments, media and embedded objects, nothing reported lost", async () => {
		const source = (await deck()).bytes
		const converted = await pptToPptx(bytesSource(source))

		if (converted.kind !== "converted") throw new Error(converted.reason)

		expect(converted.losses).toEqual([])

		const file = await saveAs(source)
		const opened = await openPptx(bytesSource(file))

		if (opened.kind !== "opened") throw new Error(opened.reason)

		expect(opened.deck.slides).toHaveLength(2)

		const first = await partText(file, "ppt/slides/slide1.xml")
		const second = await partText(file, "ppt/slides/slide2.xml")

		expect(first).toContain('<p:transition advTm="2000"><p:wipe dir="r"/><p:sndAc><p:stSnd><p:snd r:embed="')
		expect(first).toContain('presetID="2" presetClass="entr" presetSubtype="8"')
		expect(await partText(file, "ppt/comments/comment1.xml")).toContain(
			'<p:cm authorId="0" dt="2020-05-04T10:30:00.000" idx="1"><p:pos x="100" y="200"/><p:text>Looks good</p:text></p:cm>'
		)
		expect(await partText(file, "ppt/commentAuthors.xml")).toContain('name="Ann" initials="A" lastIdx="1"')
		expect(await partText(file, "ppt/_rels/presentation.xml.rels")).toContain("relationships/commentAuthors")
		expect(second).toMatch(/<p:nvPr><a:videoFile r:link="rId\d+"\/><\/p:nvPr>/u)
		expect(await partText(file, "ppt/slides/_rels/slide2.xml.rels")).toContain(
			'Target="file:///C:/clips/intro.avi" TargetMode="External"'
		)
		expect(second).toContain('<p:oleObj r:id="')
		expect(second).toContain('progId="Excel.Sheet.8"><p:embed/><p:pic>')
		expect(await opened.parts.opc.read("ppt/embeddings/oleObject1.bin")).toEqual(STORAGE)
		expect(await opened.parts.opc.read("ppt/media/audio1.wav")).toEqual(Uint8Array.of(82, 73, 70, 70))
	})

	it("keeps the deck's slide-show setup from its SlideShowDocInfoAtom", async () => {
		// penColor, restartTime, startSlide, endSlide, namedShow (32 UTF-16 units), flags, unused.
		const showInfo = (
			flags: number,
			options: { pen?: readonly number[]; restart?: number; start?: number; end?: number; name?: string }
		): Uint8Array => {
			const name = new Uint8Array(64)

			for (const [k, unit] of [...(options.name ?? "")].entries()) name.set(u16(unit.charCodeAt(0)), k * 2)

			return record(
				0x0401,
				concat(
					Uint8Array.from(options.pen ?? [0, 0, 0, 1]),
					u32(options.restart ?? 0x7fffffff),
					u16(options.start ?? 0),
					u16(options.end ?? 0),
					name,
					u16(flags),
					u16(0)
				),
				0,
				1
			)
		}
		const showOf = async (documentRecords: readonly Uint8Array[]): Promise<{ readonly file: Uint8Array; readonly show: unknown }> => {
			const file = await saveAs((await buildPpt({ slides: [{ shapes: [] }, { shapes: [] }, { shapes: [] }], documentRecords })).bytes)
			const opened = await openPptx(bytesSource(file))

			if (opened.kind !== "opened") throw new Error(opened.reason)

			return { file, show: opened.deck.show }
		}
		const namedShows = container(0x0410, [container(0x0411, [cString(0, "Short"), record(0x0412, concat(u32(256), u32(258)))])])

		// Kiosk (loops whether or not the flag says so), slides 2 to 3 of 3, no animation, no narration, advanced by hand,
		// restarting after 2 minutes, an sRGB pen.
		expect(
			(await showOf([showInfo(0x02 | 0x04 | 0x20 | 0x40, { pen: [0x12, 0x34, 0x56, 0xfe], restart: 120_000, start: 2, end: 9 })]))
				.show
		).toEqual({
			kind: "kiosk",
			loop: true,
			showNarration: false,
			showAnimation: false,
			useTimings: false,
			range: { kind: "range", start: 2, end: 3 },
			penColor: { kind: "srgb", rgb: "123456" },
			restartMs: 120_000
		})

		// Browsed by an individual, looping, the named show "Short" (custom show 0), on timings; the pen a scheme colour,
		// resolved through the master's scheme.
		const named = await showOf([namedShows, showInfo(0x01 | 0x08 | 0x10 | 0x80, { name: "Short" })])

		expect(named.show).toMatchObject({
			kind: "browse",
			loop: true,
			showAnimation: true,
			useTimings: true,
			range: { kind: "customShow", id: 0 },
			penColor: { kind: "srgb" }
		})
		expect(await partText(named.file, "ppt/presentation.xml")).toContain('<p:custShow name="Short" id="0">')

		// A named show the deck does not hold, or a range past its slides, plays every slide.
		expect((await showOf([namedShows, showInfo(0x01 | 0x08, { name: "Long" })])).show).toMatchObject({ range: { kind: "all" } })
		expect((await showOf([showInfo(0x01 | 0x04, { start: 5, end: 9 })])).show).toMatchObject({ range: { kind: "all" } })

		// Without the atom the show keeps PowerPoint's defaults; the 4:3 on-screen size keeps its type.
		const plain = await showOf([])

		expect(plain.show).toEqual({ kind: "present", loop: false, showAnimation: true, useTimings: true, range: { kind: "all" } })
		expect(await partText(plain.file, "ppt/presentation.xml")).toContain('<p:sldSz cx="9144000" cy="6858000" type="screen4x3"/>')
	})

	it("escapes names and text with the shared XML escaper and drops the file's stray controls", async () => {
		const source = (
			await buildPpt({
				slides: [
					{
						shapes: [{ text: "Fly\u0001 in", anchor: [100, 100, 2000, 600] }],
						records: [
							TRANSITION,
							container(0x1388, [
								container(0x138a, [
									cString(0, "___PPT10"),
									record(
										0x138b,
										container(0x2ee0, [
											cString(0, "A\tn\nn"),
											cString(1, "Looks\u0002 good\r>"),
											cString(2, "A\u0001"),
											record(0x2ee1, concat(u32(1), ...[2020, 5, 1, 4, 10, 30, 0, 0].map(u16), u32(100), u32(200)))
										]),
										0,
										0
									)
								])
							])
						]
					}
				],
				documentRecords: [
					container(
						0x07e4,
						[
							record(0x07e5, u32(3)),
							container(0x07e6, [
								cString(0, "Chi\rme\u0003"),
								cString(1, ".wav"),
								cString(2, "3"),
								record(0x07e7, Uint8Array.of(82, 73, 70, 70))
							])
						],
						5
					)
				],
				titleMasterName: "Title\u0004 Master"
			})
		).bytes
		const file = await saveAs(source)
		const opened = await openPptx(bytesSource(file))

		if (opened.kind !== "opened") throw new Error(opened.reason)

		const authors = parseXml(await opened.parts.opc.read("ppt/commentAuthors.xml"))
		const author = authors.firstChildElement(authors.documentElement())

		// Tab and line feed are character references in an attribute, so they survive attribute-value normalisation.
		expect(await partText(file, "ppt/commentAuthors.xml")).toContain('name="A&#9;n&#10;n" initials="A" lastIdx="1"')
		expect(authors.attribute(author, "name")).toBe("A\tn\nn")
		expect(await partText(file, "ppt/comments/comment1.xml")).toContain("<p:text>Looks good\n&gt;</p:text>")
		// A carriage return in a name is kept as a character reference.
		expect(await partText(file, "ppt/slides/slide1.xml")).toContain('name="Chi&#13;me"/></p:stSnd>')
		expect(await partText(file, "ppt/slides/slide1.xml")).toContain("<a:t>Fly in</a:t>")
		// A title master's name becomes its layout's name.
		expect(await partText(file, "ppt/slideLayouts/slideLayout1.xml")).toContain('<p:cSld name="Title Master"><p:spTree>')
	})

	it("gives the same bytes every time", async () => {
		const source = (await deck()).bytes

		expect(await saveAs(source)).toEqual(await saveAs(source))
	})

	it("seals an encrypted deck's copy as Agile under its password", { timeout: budget(120_000) }, async () => {
		const password = "Secret ppt"
		const plain = await saveAs((await deck()).bytes)
		const sealed = await saveAs((await deck(password)).bytes, password)

		expect(isSealedOfficeFile(sealed)).toBe(true)

		const open = await openEncryptedPackage(bytesSource(sealed))

		if (open.kind !== "needsPassword") throw new Error(open.kind)

		expect((await open.locked.unlock("wrong")).ok).toBe(false)

		const unlocked = await open.locked.unlock(password)

		if (!unlocked.ok) throw new Error(unlocked.reason)

		expect(unlocked.document.bytes).toEqual(plain)

		// Opt-in through FILEN_OFFICE_MSOFFCRYPTO (a Python with msoffcrypto-tool installed).
		const python = msoffcryptoPython()

		if (python === undefined) return

		const directory = mkdtempSync(join(tmpdir(), "ppt-save-as-"))

		try {
			writeFileSync(join(directory, "in.pptx"), sealed)

			const detect = spawnSync(python, ["-I", "-m", "msoffcrypto", "-t", "-v", join(directory, "in.pptx")], { encoding: "utf8" })

			expect(detect.stdout + detect.stderr).toMatch(/agile/iu)

			const run = spawnSync(
				python,
				["-I", "-m", "msoffcrypto", "-p", password, join(directory, "in.pptx"), join(directory, "out.pptx")],
				{
					encoding: "utf8"
				}
			)

			expect(run.status).toBe(0)
			expect(new Uint8Array(readFileSync(join(directory, "out.pptx")))).toEqual(plain)
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	})

	const corpus = join(CORPUS_DIR, "ppt")

	it.skipIf(!existsSync(corpus))(
		"saves every corpus deck as a .pptx the pptx reader opens, twice to the same bytes",
		{ timeout: budget(600_000) },
		async () => {
			const failed: string[] = []
			let saved = 0

			for (const name of readdirSync(corpus)) {
				const source = new Uint8Array(readFileSync(join(corpus, name)))
				const converted = await pptToPptx(bytesSource(source))

				if (converted.kind !== "converted") continue

				const first = memorySink()
				const second = memorySink()

				await pptAsPptx(converted, first)
				await pptAsPptx(converted, second)

				const opened = await openPptx(bytesSource(first.bytes()))

				if (opened.kind !== "opened" || opened.deck.slides.length !== converted.slides) failed.push(`${name}: ${opened.kind}`)
				else if (Buffer.compare(first.bytes(), second.bytes()) !== 0) failed.push(`${name}: second save differs`)
				else saved++
			}

			expect(failed).toEqual([])
			expect(saved).toBeGreaterThan(90)
		}
	)
})

describe("ppt Download as .pptx of a deck with macros", () => {
	// DocInfoListContainer > VBAInfoContainer > VBAInfoAtom (§2.4.10–§2.4.11): persistIdRef, fHasMacros, version 2.
	const vbaInfo = (persistIdRef: number): Uint8Array =>
		container(0x07d0, [container(0x03ff, [record(0x0400, concat(u32(persistIdRef), u32(1), u32(2)), 0, 2)])])
	const MACRO_MAIN = "application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml"

	async function converted(storage: Uint8Array | undefined): Promise<{ readonly source: Uint8Array; readonly losses: unknown }> {
		const source = (
			await buildPpt({
				slides: [{ shapes: [] }],
				documentRecords: [vbaInfo(storage === undefined ? 77 : 101)],
				...(storage === undefined ? {} : { objects: new Map([[101, storage]]) })
			})
		).bytes
		const result = await pptToPptx(bytesSource(source))

		if (result.kind !== "converted") throw new Error(result.reason)

		return { source, losses: result.losses }
	}

	it.each([
		["stored", record(0x1011, STORAGE, 0)],
		["compressed", record(0x1011, concat(u32(STORAGE.length), new Uint8Array(deflateSync(STORAGE))), 1)],
		[
			"sync-flushed",
			record(0x1011, concat(u32(STORAGE.length), new Uint8Array(deflateSync(STORAGE, { finishFlush: constants.Z_SYNC_FLUSH }))), 1)
		]
	])("keeps a %s VBA project inert as a macro-enabled package's vbaProject.bin", async (_, storage) => {
		const { source, losses } = await converted(storage)

		expect(losses).toEqual([])

		const file = await saveAs(source)
		const opened = await openPptx(bytesSource(file))

		if (opened.kind !== "opened") throw new Error(opened.reason)

		expect(opened.deck.variant).toBe("pptm")
		expect(opened.deck.opaque).toContainEqual({ part: "/ppt/vbaProject.bin", kind: "vbaProject" })
		expect(await opened.parts.opc.read("ppt/vbaProject.bin")).toEqual(STORAGE)

		const types = await opened.parts.opc.contentTypes()

		expect(types.typeOf("ppt/presentation.xml")).toBe(MACRO_MAIN)
		expect(types.typeOf("ppt/vbaProject.bin")).toBe("application/vnd.ms-office.vbaProject")
		expect(await partText(file, "ppt/_rels/presentation.xml.rels")).toContain(
			'Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"'
		)
	})

	it.each([
		["missing", undefined],
		["damaged", record(0x1011, concat(u32(STORAGE.length), new Uint8Array(deflateSync(STORAGE)).subarray(0, 8)), 1)]
	])("reports the macros and writes a plain package when the project's storage is %s", async (_, storage) => {
		const { source, losses } = await converted(storage)

		expect(losses).toEqual([{ kind: "macros", count: 1 }])

		const file = await saveAs(source)
		const opened = await openPptx(bytesSource(file))

		if (opened.kind !== "opened") throw new Error(opened.reason)

		expect(opened.deck.variant).toBe("pptx")
		expect(opened.parts.opc.has("ppt/vbaProject.bin")).toBe(false)
		expect((await opened.parts.opc.contentTypes()).typeOf("ppt/presentation.xml")).toBe(
			"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"
		)
	})
})

describe("slides, masters and links of a .ppt as .pptx", () => {
	async function parts(options: Parameters<typeof buildPpt>[0]): Promise<(name: string) => Promise<string>> {
		const converted = await pptToPptx(bytesSource((await buildPpt(options)).bytes))

		if (converted.kind !== "converted") throw new Error(converted.reason)

		return async name => new TextDecoder().decode(await converted.pptx.read(name))
	}

	const body = (xml: string): string => /<a:bodyPr [^>]*>/u.exec(xml)?.[0] ?? ""

	it("gives a title slide's placeholder the title master's anchor, insets and wrap", async () => {
		// The title: anchored middle, no left inset, no wrap; the slide's names it as its master shape (hspMaster).
		const title = { placeholder: { type: 3, position: 0 }, anchor: [100, 300, 5400, 700] } as const
		const read = await parts({
			titleMasterName: "Titles",
			titleMasterShapes: [
				{
					...title,
					text: "Master title",
					textType: 6,
					properties: [
						[0x0081, 0],
						[0x0085, 2],
						[0x0087, 1]
					]
				}
			],
			slides: [
				{
					titleMaster: true,
					layout: 0,
					shapes: [
						{ ...title, placeholder: { type: 15, position: 0 }, text: "Opening", textType: 6, properties: [[0x0301, 0x501]] }
					]
				}
			]
		})
		const slide = body(await read("ppt/slides/slide1.xml"))

		expect(slide).toBe(body(await read("ppt/slideLayouts/slideLayout1.xml")))
		expect(slide).toContain('wrap="none" lIns="0"')
		expect(slide).toContain('anchor="ctr"')
	})

	// A slide number placeholder on the master, shown by the deck's HeadersFooters (fHasSlideNumber 0x8, fHasFooter 0x20).
	const numbered = {
		masterShapes: [
			{
				text: "*",
				textRecords: [record(0x0fd8, u32(0))],
				placeholder: { type: 8, position: 4 },
				anchor: [3900, 4400, 5600, 4200]
			}
		],
		documentRecords: [container(0x0fd9, [record(0x0fda, concat(u16(0), u16(0x28)))], 3)]
	} as const

	it.each([
		[0, "0", "1"],
		[5, "5", "6"]
	])("numbers the slides of a deck that starts at %i from there", async (firstSlideNumber, first, second) => {
		const read = await parts({ ...numbered, firstSlideNumber, slides: [{ shapes: [] }, { shapes: [] }] })
		const field = async (name: string): Promise<string | undefined> =>
			/<a:fld [^>]*type="slidenum">.*?<a:t>([^<]*)</u.exec(await read(name))?.[1]

		expect(await read("ppt/presentation.xml")).toContain(` firstSlideNum="${first}"`)
		expect(await field("ppt/slides/slide1.xml")).toBe(first)
		expect(await field("ppt/slides/slide2.xml")).toBe(second)
	})

	it("reports a loss by the slide's place, whatever number the slide shows", async () => {
		const converted = await pptToPptx(
			bytesSource(
				(
					await buildPpt({
						firstSlideNumber: 0,
						// A curved arrow turned further than its preset is drawn.
						slides: [{ shapes: [{ shapeType: 103, anchor: [100, 100, 2000, 600], properties: [[0x0147, 16000]] }] }]
					})
				).bytes
			)
		)

		expect(converted.kind === "converted" && converted.losses).toEqual([{ kind: "geometry", count: 1, slides: [1] }])
	})

	it("shows no footer placeholders on a title slide of the main master when the deck leaves them out there", async () => {
		const slides = [
			{ shapes: [], layout: 0 },
			{ shapes: [], layout: 1 }
		]
		const omitted = await parts({ ...numbered, omitTitlePlaceholders: true, slides })
		const shown = await parts({ ...numbered, slides })

		expect(await omitted("ppt/slides/slide1.xml")).not.toContain('type="sldNum"')
		expect(await omitted("ppt/slides/slide2.xml")).toContain('type="sldNum"')
		expect(await shown("ppt/slides/slide1.xml")).toContain('type="sldNum"')
	})

	it.each([
		["a web page's section", 8, "https://example.org/page", "section", "https://example.org/page#section"],
		["a location written with its #", 8, "https://example.org/page", "#section", "https://example.org/page#section"],
		["a location with a space, encoded once", 8, "http://example.org/", "My sec%20tion", "http://example.org/#My%20sec%20tion"],
		["a target that names a section itself", 8, "https://example.org/page#a", "b", "https://example.org/page#a"],
		["a target that is no web page", 8, "mailto:a@example.org", "b", "mailto:a@example.org"],
		["a slide of another presentation", 9, "other.ppt", "256,1,Title", "other.ppt"]
	])("links to %s", async (_, type, target, location, expected) => {
		const click = container(0x0ff2, [record(0x0ff3, concat(u32(0), u32(7), Uint8Array.of(4, 0, 0, 0, type, 0, 0, 0)))])
		const read = await parts({
			slides: [{ shapes: [{ text: "Link", anchor: [100, 100, 2000, 600], clientData: [click] }] }],
			documentRecords: [
				container(0x0409, [
					container(0x0fd7, [record(0x0fd3, u32(7)), cString(0, "Link"), cString(1, target), cString(3, location)])
				])
			]
		})

		expect(await read("ppt/slides/_rels/slide1.xml.rels")).toContain(`Target="${expected}" TargetMode="External"`)
	})
})
