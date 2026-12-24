import { webcrypto } from "node:crypto"
import * as mupdf from "mupdf"
import { PFX } from "pkijs"
import { describe, expect, it, vi } from "vitest"
import {
	BYTE_RANGE_SENTINEL,
	PdfPkcs12Error,
	PdfPlaceholderError,
	buildPdfCms,
	certificateInfo,
	importPkcs12,
	locatePlaceholder,
	patchByteRange,
	patchContents,
	type PdfSigningIdentity
} from "../core/pdfsign"
import { parseCms, verifyCms } from "../core/pdfsign/cms"
import { cmsCapacity } from "../core/pdfsign/cmsBuild"
import { createPdfDigest } from "../dom/pdfedit/digest"
import { addPdfSignatureField, PdfSignRefusal, signPdfDocument } from "../dom/pdfedit/sign"
import { prepareSignatureText, signatureTextLines, type PdfSignatureTextLayout } from "../dom/pdfedit/signText"
import { prepareTextEdit } from "../dom/pdfedit/textEdit/prepare"
import { signedFixture } from "./pdfSignFixtures"
import { nodeFontAssets } from "./sheetPdfFixtures"
import {
	P12_UNICODE_PASSWORD,
	loadIdentity,
	p12Fixture,
	signBytes,
	signRequest,
	signingSubtle,
	verifySigned
} from "./pdfSignCreateFixtures"
import { budget } from "./timing"

async function digestOf(bytes: Uint8Array, identity: PdfSigningIdentity): Promise<Uint8Array> {
	const digest = await createPdfDigest(identity.scheme.digest, bytes.length)

	digest.update(bytes)

	return digest.digest()
}

// Grows MuPDF's heap (large pixmaps until it grows, then freed): views of it taken before are detached (length 0).
function growHeap(): void {
	const probe = new mupdf.Buffer()
	const view = probe.asUint8Array()
	const held: mupdf.Pixmap[] = []

	while (view.buffer.byteLength !== 0) held.push(new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 4096, 4096], false))

	for (const pixmap of held) pixmap.destroy()

	probe.destroy()
}

async function importFailure(name: string, password?: string): Promise<string> {
	try {
		await loadIdentity(name, password)
	} catch (error) {
		if (error instanceof PdfPkcs12Error) return error.reason

		throw error
	}

	return "imported"
}

describe("PKCS#12 import", () => {
	it.each([
		["rsa2048", "RSASSA-PKCS1-v1_5", "SHA-256"],
		["rsa4096", "RSASSA-PKCS1-v1_5", "SHA-256"],
		["rsapss", "RSA-PSS", "SHA-256"],
		["p256", "ECDSA", "SHA-256"],
		["p384", "ECDSA", "SHA-384"],
		["p521", "ECDSA", "SHA-512"],
		["ed25519", "Ed25519", "SHA-512"],
		["legacy-rc2", "RSASSA-PKCS1-v1_5", "SHA-256"],
		["legacy-3des", "RSASSA-PKCS1-v1_5", "SHA-256"],
		["legacy-3des-p256", "ECDSA", "SHA-256"]
	])("reads %s: key, leaf by localKeyId, chain to the root", async (name, scheme, digest) => {
		const identity = await loadIdentity(name)

		expect(identity.scheme).toMatchObject({ name: scheme, digest })
		expect(identity.chain.map(cert => certificateInfo(cert).commonName)).toEqual([`${name} signer`, "Fixture Signing Root"])
	})

	it("takes a non-ASCII password as UTF-8 (PBKDF2) and BMPString (MAC, legacy PBE)", async () => {
		for (const name of ["unicode", "unicode-3des"]) {
			const identity = await loadIdentity(name, P12_UNICODE_PASSWORD)

			expect(certificateInfo(identity.chain[0] ?? fail()).commonName).toBe(`${name} signer`)
			expect(await importFailure(name, "Passwort")).toBe("password")
		}
	})

	it("keeps the key non-extractable", async () => {
		const identity = await loadIdentity("rsa2048")

		await expect(signingSubtle.digest("SHA-256", new Uint8Array(1))).resolves.toBeInstanceOf(ArrayBuffer)
		expect(identity.key).toMatchObject({ extractable: false, usages: ["sign"] })
	})

	it("refuses a wrong password, Brainpool, a weak key, a key without its certificate and non-PKCS#12 bytes", async () => {
		expect(await importFailure("rsa2048", "wrong")).toBe("password")
		expect(await importFailure("legacy-3des", "wrong")).toBe("password")
		expect(await importFailure("brainpool")).toBe("algorithm")
		expect(await importFailure("rsa1024")).toBe("weakKey")
		expect(await importFailure("mismatch")).toBe("keyMismatch")
		expect(await importFailure("unicode-3des", "Pässwörd-密码x")).toBe("password")

		const notP12 = await (async () => {
			try {
				await (await import("../core/pdfsign")).importPkcs12(new Uint8Array([1, 2, 3]), "x", { subtle: signingSubtle })
			} catch (error) {
				return error instanceof PdfPkcs12Error ? error.reason : "other"
			}

			return "imported"
		})()

		expect(notP12).toBe("malformed")
	})

	it("tells a PBES2 cipher it cannot decrypt from a wrong password", async () => {
		expect(await importFailure("pbes2-3des")).toBe("malformed")
		expect(await importFailure("pbes2-3des", "wrong")).toBe("password")
	})

	it("does not blame a password the MAC proved for a key size the browser refuses", async () => {
		expect(await importFailure("pbes2-aes192")).toBe("imported")

		const deriveKey = webcrypto.subtle.deriveKey.bind(webcrypto.subtle)
		// As Chromium's WebCrypto.
		const spy = vi.spyOn(webcrypto.subtle, "deriveKey").mockImplementation((...args) => {
			const derived = args[2]

			return typeof derived === "object" && "length" in derived && derived.length === 192
				? Promise.reject(new DOMException("192-bit AES keys are not supported", "OperationError"))
				: deriveKey(...args)
		})

		try {
			expect(await importFailure("pbes2-aes192")).toBe("malformed")
			expect(await importFailure("pbes2-aes192", "wrong")).toBe("password")
			expect(await importFailure("rsa2048")).toBe("imported")
		} finally {
			spy.mockRestore()
		}
	})

	it("reports a wrong password for a container without a MAC", async () => {
		const { authSafe, macData } = PFX.fromBER(p12Fixture("rsa2048").slice().buffer)

		expect(macData).toBeDefined()

		const bytes = new Uint8Array(new PFX({ authSafe }).toSchema().toBER())

		await expect(importPkcs12(bytes, "fixture-password", { subtle: signingSubtle })).resolves.toBeDefined()
		await expect(importPkcs12(bytes, "wrong", { subtle: signingSubtle })).rejects.toMatchObject({ reason: "password" })
	})

	it("needs node-forge only for legacy containers", async () => {
		const { importPkcs12 } = await import("../core/pdfsign")

		await expect(importPkcs12(p12Fixture("rsa2048"), "fixture-password", { subtle: signingSubtle })).resolves.toBeDefined()
		await expect(importPkcs12(p12Fixture("legacy-3des"), "fixture-password", { subtle: signingSubtle })).rejects.toMatchObject({
			reason: "algorithm"
		})
	})
})

describe("CMS signatures", () => {
	it.each([
		["rsa2048", "RSA 2048"],
		["rsa4096", "RSA 4096"],
		["rsapss", "RSA-PSS 2048"],
		["p256", "ECDSA P-256"],
		["p384", "ECDSA P-384"],
		["p521", "ECDSA P-521"],
		["ed25519", "Ed25519"]
	])("%s verifies with our verifier and fits its estimate", async (name, algorithm) => {
		const identity = await loadIdentity(name)
		const content = new TextEncoder().encode("signed bytes")
		const digest = await digestOf(content, identity)
		const der = await buildPdfCms(identity, digest, signingSubtle)
		const parsed = parseCms(der)

		if (!parsed.ok) throw new Error("parse failed")

		expect(der.length).toBeLessThanOrEqual(cmsCapacity(identity))
		expect(parsed.cms.content).toBeNull()
		expect(parsed.cms.signer.signedAttrs?.attributes.map(attribute => attribute.type).sort()).toEqual([
			"1.2.840.113549.1.9.16.2.47",
			"1.2.840.113549.1.9.3",
			"1.2.840.113549.1.9.4"
		])
		expect(await verifyCms(parsed.cms, digest, { subtle: signingSubtle, createDigest: createPdfDigest })).toEqual({
			ok: true,
			algorithm
		})
		expect(
			await verifyCms(
				parsed.cms,
				digest.map(byte => byte ^ 1),
				{ subtle: signingSubtle, createDigest: createPdfDigest }
			)
		).toMatchObject({
			ok: false,
			reason: "digestMismatch"
		})
	})
})

describe("signing a PDF", () => {
	it(
		"signs a new field: unchanged since signing, pdf.js agrees, earlier bytes untouched",
		async () => {
			const original = signedFixture("unsigned.pdf")
			const identity = await loadIdentity("rsa2048")
			const signed = await signBytes(original, identity)
			const report = await verifySigned(signed)

			expect(signed.subarray(0, original.length)).toEqual(original)
			expect(report.signatures).toHaveLength(1)
			expect(report.signatures[0]).toMatchObject({
				field: "Signature2",
				state: "unchanged",
				algorithm: "RSA 2048",
				digest: "SHA-256",
				name: "Fixture Signer",
				reason: "Approval",
				location: "Berlin",
				claimedTime: Date.UTC(2026, 10, 14, 12),
				subFilter: "ETSI.CAdES.detached",
				signedLength: signed.length,
				page: 0
			})
		},
		budget(30_000)
	)

	it.each(["p256", "p384", "ed25519", "rsapss", "legacy-3des"])(
		"signs with %s",
		async name => {
			const signed = await signBytes(signedFixture("unsigned.pdf"), await loadIdentity(name))

			expect((await verifySigned(signed)).signatures[0]?.state).toBe("unchanged")
		},
		budget(30_000)
	)

	it(
		"signs an existing empty signature field with an image appearance",
		async () => {
			const identity = await loadIdentity("p256")
			const png = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 20], false)

			png.clear(80)

			const signed = await signBytes(signedFixture("unsigned.pdf"), identity, {
				placement: { kind: "field", name: "Signature1" },
				visual: { kind: "image", png: png.asPNG().slice() }
			})
			const report = await verifySigned(signed)

			expect(report.signatures).toEqual([
				expect.objectContaining({ field: "Signature1", state: "unchanged", rect: [72, 600, 272, 660] })
			])

			// The widget shows our appearance, nobody else's was regenerated.
			const document = new mupdf.PDFDocument(signed.slice())
			const widget = document
				.loadPage(0)
				.getWidgets()
				.find(item => item.getName() === "Signature1")

			expect(widget?.getObject().get("AP", "N").isStream()).toBe(true)
			expect(
				document
					.loadPage(0)
					.getWidgets()
					.find(item => item.getName() === "Name")
					?.getObject()
					.get("AP")
					.isNull()
			).toBe(true)
		},
		budget(30_000)
	)

	it(
		"adds a second signature that keeps the first valid (changed, allowed)",
		async () => {
			const signed = await signBytes(signedFixture("approval-rsa.pdf"), await loadIdentity("p384"), {
				placement: { kind: "rect", page: 0, rect: [320, 300, 520, 360] }
			})
			const [first, second] = (await verifySigned(signed)).signatures

			expect(first).toMatchObject({ field: "Signature1", state: "changed", changes: { allowed: true, kinds: ["signature"] } })
			expect(second).toMatchObject({ field: "Signature2", state: "unchanged", algorithm: "ECDSA P-384" })
		},
		budget(30_000)
	)

	it(
		"certifies at level 2, after which filling the form is allowed",
		async () => {
			const certified = await signBytes(signedFixture("unsigned.pdf"), await loadIdentity("rsa2048"), { certify: 2 })

			expect((await verifySigned(certified)).signatures[0]).toMatchObject({ state: "unchanged", certification: 2 })

			const document = new mupdf.PDFDocument(certified.slice())
			const field = document
				.loadPage(0)
				.getWidgets()
				.find(item => item.getName() === "Name")

			field?.setTextValue("Ada")
			field?.update()

			const filled = document.saveToBuffer("incremental").asUint8Array().slice()

			expect((await verifySigned(filled)).signatures[0]).toMatchObject({
				state: "changed",
				certification: 2,
				changes: { allowed: true, kinds: ["form"] }
			})

			// Only the first signature certifies; a level 1 certification allows no more signatures.
			expect(() => addPdfSignatureField(mupdf, new mupdf.PDFDocument(certified.slice()), signRequest({ certify: 3 }))).toThrow(
				expect.objectContaining({ reason: "certifyAfterSignature" })
			)

			const locked = await signBytes(signedFixture("unsigned.pdf"), await loadIdentity("rsa2048"), { certify: 1 })

			expect(() => addPdfSignatureField(mupdf, new mupdf.PDFDocument(locked.slice()), signRequest())).toThrow(PdfSignRefusal)
		},
		budget(30_000)
	)

	it(
		"keeps /Contents unencrypted in an encrypted document",
		async () => {
			const source = new mupdf.PDFDocument(signedFixture("unsigned.pdf"))
			const encrypted = source.saveToBuffer("encrypt=aes-256,user-password=open,owner-password=owner").asUint8Array().slice()
			const signed = await signBytes(encrypted, await loadIdentity("rsa2048"), {}, { password: "open" })
			const report = await verifySigned(signed, "open")

			expect(report.signatures[0]).toMatchObject({ state: "unchanged", name: "Fixture Signer" })
			expect(new TextDecoder("latin1").decode(signed.subarray(encrypted.length))).toMatch(/\/Contents\s*<30[0-9A-F]+>/)
		},
		budget(30_000)
	)

	it(
		"saves again with room for a signature larger than the placeholder",
		async () => {
			const original = signedFixture("unsigned.pdf")
			const signed = await signBytes(original, await loadIdentity("rsa4096"), {}, { capacity: 64 })
			const report = await verifySigned(signed)

			expect(report.signatures[0]).toMatchObject({ state: "unchanged", revision: 3, signedLength: signed.length })
			expect(report.revisions).toBe(3)
			expect(signed.subarray(0, original.length)).toEqual(original)
		},
		budget(30_000)
	)

	it(
		"saves again with room for a larger signature when the wasm memory grew after the first pass",
		async () => {
			const original = signedFixture("unsigned.pdf")
			const identity = await loadIdentity("rsa4096")
			const document = new mupdf.PDFDocument(original.slice())
			const draft = addPdfSignatureField(mupdf, document, signRequest({ capacity: 64 }))
			let grown = false
			const revision = await signPdfDocument(mupdf, document, draft, {
				baseLength: original.length,
				password: null,
				capacity: 64,
				digest: identity.scheme.digest,
				createDigest: createPdfDigest,
				sign: async digest => {
					const cms = await buildPdfCms(identity, digest, signingSubtle)

					if (!grown) {
						growHeap()
						grown = true
					}

					return cms
				}
			})
			const signed = revision.buffer.asUint8Array().slice()

			revision.destroy()
			document.destroy()

			const report = await verifySigned(signed)

			expect(report.signatures[0]).toMatchObject({ state: "unchanged", revision: 3, signedLength: signed.length })
			expect(signed.subarray(0, original.length)).toEqual(original)
		},
		budget(30_000)
	)

	it(
		"patches the signature into the output when the wasm memory grew while it was signed",
		async () => {
			const original = signedFixture("unsigned.pdf")
			const identity = await loadIdentity("rsa2048")
			const document = new mupdf.PDFDocument(original.slice())
			const capacity = cmsCapacity(identity)
			const draft = addPdfSignatureField(mupdf, document, signRequest({ capacity }))
			const revision = await signPdfDocument(mupdf, document, draft, {
				baseLength: original.length,
				password: null,
				capacity,
				digest: identity.scheme.digest,
				createDigest: createPdfDigest,
				sign: async digest => {
					const cms = await buildPdfCms(identity, digest, signingSubtle)

					growHeap()

					return cms
				}
			})
			const signed = revision.bytes.slice()

			revision.destroy()
			document.destroy()

			expect((await verifySigned(signed)).signatures[0]).toMatchObject({
				state: "unchanged",
				revision: 2,
				signedLength: signed.length
			})
		},
		budget(30_000)
	)

	it("shows non-Latin text and refuses a missing field or page", async () => {
		const identity = await loadIdentity("rsa2048")
		const signed = await signBytes(signedFixture("unsigned.pdf"), identity, { lines: ["Подписано: Ωμέγα"], visual: null })
		const widget = new mupdf.PDFDocument(signed.slice())
			.loadPage(0)
			.getWidgets()
			.find(item => item.getName() === "Signature2")
		const text = widget?.toDisplayList().toStructuredText("preserve-whitespace").asText()

		expect(text).toContain("Подписано: Ωμέγα")
		expect((await verifySigned(signed)).signatures[0]?.state).toBe("unchanged")

		const document = new mupdf.PDFDocument(signedFixture("unsigned.pdf"))

		expect(() => addPdfSignatureField(mupdf, document, signRequest({ placement: { kind: "field", name: "Nope" } }))).toThrow(
			expect.objectContaining({ reason: "fieldNotFound" })
		)
		expect(() =>
			addPdfSignatureField(mupdf, document, signRequest({ placement: { kind: "rect", page: 9, rect: [0, 0, 1, 1] } }))
		).toThrow(expect.objectContaining({ reason: "pageOutOfRange" }))
	})
})

describe("signature text Helvetica cannot show", () => {
	const TEXTS: Readonly<Record<string, readonly string[]>> = {
		ja: ["山田 太郎 によるデジタル署名", "日付: 2026年12月24日", "理由: この文書を承認します"],
		hi: ["John Smith द्वारा डिजिटल रूप से हस्ताक्षरित", "तारीख: 24 दिस॰ 2026"],
		th: ["ลงนามแบบดิจิทัลโดย John Smith", "วันที่: 24 ธ.ค. 2569"],
		vi: ["Được ký số bởi Nguyễn Văn Đức", "Ngày: 24 thg 12, 2026"],
		en: ["Digitally signed by יוסי כהן", "Reason: الموافقة"]
	}

	async function laidOut(lines: readonly string[], language?: string): Promise<PdfSignatureTextLayout> {
		let missing = true
		const layout = await prepareSignatureText(lines, language, async ({ source, text, style }) => {
			const prepared = await prepareTextEdit(source, text, nodeFontAssets, style)

			missing = prepared?.missing ?? true

			return prepared
		})

		if (layout === null) throw new Error("no layout")

		expect(missing).toBe(false)

		return layout
	}

	// The signature's own drawing: its lines as text, and where each is on the page as shown.
	function shown(signed: Uint8Array, field: string): { text: string; boxes: mupdf.Rect[]; rect: mupdf.Rect } {
		const widget = new mupdf.PDFDocument(signed.slice())
			.loadPage(0)
			.getWidgets()
			.find(item => item.getName() === field)

		if (widget === undefined) throw new Error("no widget")

		const structured = widget.toDisplayList().toStructuredText("preserve-whitespace")
		const boxes: mupdf.Rect[] = []

		structured.walk({ beginLine: bbox => boxes.push(bbox) })

		return { text: structured.asText().normalize("NFC"), boxes, rect: widget.getRect() }
	}

	function inside([x0, y0, x1, y1]: mupdf.Rect, rect: mupdf.Rect): boolean {
		return x0 >= rect[0] - 1 && y0 >= rect[1] - 1 && x1 <= rect[2] + 1 && y1 <= rect[3] + 1
	}

	it.each(Object.entries(TEXTS))(
		"shows %s lines beside a drawing and signs them",
		async (language, lines) => {
			const layout = await laidOut(lines, language)
			const signed = await signBytes(signedFixture("unsigned.pdf"), await loadIdentity("p256"), { lines, layout })
			const { text, boxes, rect } = shown(signed, "Signature2")

			expect(text).not.toContain("?")
			expect(text).not.toContain("\ufffd")
			expect(boxes.every(box => inside(box, rect))).toBe(true)
			// Right of the drawing.
			expect(Math.min(...boxes.map(box => box[0]))).toBeGreaterThan((rect[0] + rect[2]) / 2 - 12)
			expect((await verifySigned(signed)).signatures[0]?.state).toBe("unchanged")

			if (language !== "en") for (const line of lines) expect(text).toContain(line)
		},
		budget(60_000)
	)

	it(
		"keeps an image signature beside the text and an earlier signature valid, and leaves the form's fonts alone",
		async () => {
			const lines = TEXTS["ja"] ?? []
			const png = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 20], false)

			png.clear(80)

			const source = signedFixture("approval-rsa.pdf")
			const fonts = (bytes: Uint8Array): string =>
				String(new mupdf.PDFDocument(bytes.slice()).getTrailer().get("Root", "AcroForm", "DR"))
			const signed = await signBytes(source, await loadIdentity("p256"), {
				placement: { kind: "rect", page: 0, rect: [320, 300, 520, 360] },
				visual: { kind: "image", png: png.asPNG().slice() },
				lines,
				layout: await laidOut(lines, "ja")
			})
			const [first, second] = (await verifySigned(signed)).signatures

			expect(first).toMatchObject({ state: "changed", changes: { allowed: true, kinds: ["signature"] } })
			expect(second).toMatchObject({ field: "Signature2", state: "unchanged" })
			expect(shown(signed, "Signature2").text).toContain(lines[0])
			expect(fonts(signed)).toBe(fonts(source))

			const images: string[] = []

			new mupdf.PDFDocument(signed.slice())
				.loadPage(0)
				.getWidgets()
				.find(item => item.getName() === "Signature2")
				?.getObject()
				.get("AP", "N", "Resources", "XObject")
				.forEach((value, key) => images.push(`${String(key)} ${String(value.get("Subtype"))}`))

			expect(images.sort()).toEqual(["Im1 /Image", "Tx1 /Form"])
		},
		budget(60_000)
	)

	it(
		"stands upright on a turned page",
		async () => {
			const turned = new mupdf.PDFDocument(signedFixture("unsigned.pdf"))

			turned.findPage(0).put("Rotate", 90)

			const lines = TEXTS["ja"] ?? []
			const signed = await signBytes(turned.saveToBuffer("").asUint8Array().slice(), await loadIdentity("p256"), {
				lines,
				layout: await laidOut(lines, "ja")
			})
			const { text, boxes, rect } = shown(signed, "Signature2")

			expect(text).toContain(lines[0])
			expect(boxes.every(box => inside(box, rect) && box[2] - box[0] > box[3] - box[1])).toBe(true)
			expect((await verifySigned(signed)).signatures[0]?.state).toBe("unchanged")
		},
		budget(60_000)
	)

	it(
		"sizes the text as Helvetica's: 24 pt at most, down to the box's width",
		async () => {
			const heights: number[] = []

			for (const width of [60, 200, 500]) {
				const rect: mupdf.Rect = [50, 300, 50 + width, 400]
				const signed = await signBytes(signedFixture("unsigned.pdf"), await loadIdentity("p256"), {
					placement: { kind: "rect", page: 0, rect },
					visual: null,
					lines: ["署名者"],
					layout: await laidOut(["署名者"], "ja")
				})
				const [box = [0, 0, 0, 0]] = shown(signed, "Signature2").boxes

				expect(inside(box, rect)).toBe(true)
				heights.push(box[2] - box[0])
			}

			// Three em wide: the box's width at 60 pt (6% padding on each side), 72 pt from there on.
			expect(heights[0]).toBeCloseTo(60 - 2 * 3.6, 0)
			expect(heights[1]).toBeCloseTo(72, 0)
			expect(heights[2]).toBeCloseTo(72, 0)
		},
		budget(60_000)
	)

	it("never asks for a layout Helvetica makes unnecessary, and writes the same bytes with or without one", async () => {
		const prepare = vi.fn(() => Promise.resolve(null))
		const lines = ["Подписано: Ωμέγα", "İmzalayan: Çağrı Şahin", "Date: 24 déc. 2026 – “x”"]

		expect(await prepareSignatureText(lines, "ru", prepare)).toBeNull()
		expect(prepare).not.toHaveBeenCalled()

		const saved = (layout?: PdfSignatureTextLayout): string => {
			const document = new mupdf.PDFDocument(signedFixture("unsigned.pdf"))

			addPdfSignatureField(mupdf, document, signRequest({ lines, capacity: 64, ...(layout === undefined ? {} : { layout }) }))

			// But for the file identifier, new with every save.
			return new TextDecoder("latin1")
				.decode(document.saveToBuffer("incremental").asUint8Array())
				.replaceAll(/\/ID\s*\[[^\]]*\]/gu, "")
		}

		expect(saved({ bytes: new Uint8Array([1]), extents: lines.map(() => [0, 10] as const) })).toEqual(saved())
	})

	it("passes only characters Helvetica has for ones that need no layout", async () => {
		const font = new mupdf.Font("Helvetica")
		const prepare = vi.fn(() => Promise.resolve(null))
		const lacking: string[] = []

		for (let code = 0x20; code < 0x3000; code++) {
			const char = String.fromCodePoint(code)

			prepare.mockClear()
			await prepareSignatureText([`a${char}`], undefined, prepare).catch(() => null)

			if (prepare.mock.calls.length === 0 && signatureTextLines([char]).join("") === char && font.encodeCharacter(code) <= 0)
				lacking.push(code.toString(16))
		}

		expect(lacking).toEqual([])
	})

	it("refuses text it has no layout for", () => {
		const document = new mupdf.PDFDocument(signedFixture("unsigned.pdf"))

		expect(() => addPdfSignatureField(mupdf, document, signRequest({ lines: ["署名"] }))).toThrow(
			expect.objectContaining({ reason: "textLayout" })
		)
	})
})

describe("signature placeholders", () => {
	const ascii = (text: string): Uint8Array => new TextEncoder().encode(text)
	const sentinel = String(BYTE_RANGE_SENTINEL)
	const object = (contents: string, extra = ""): string =>
		`7 0 obj\n<</Type/Sig/ByteRange[0 ${sentinel} ${sentinel} ${sentinel}]/Contents<${contents}>${extra}>>\nendobj\n`

	it("patches /ByteRange in place and writes the CMS as hex", () => {
		const prefix = "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n"
		const bytes = ascii(`${prefix}${object("0".repeat(8))}trailer\n%%EOF\n`)
		const placeholder = locatePlaceholder(bytes, 7, prefix.length, 4)
		const range = patchByteRange(bytes, placeholder)

		expect(range).toEqual([0, placeholder.contentsStart, placeholder.contentsEnd, bytes.length - placeholder.contentsEnd])
		expect(patchContents(bytes, placeholder, new Uint8Array([0xab, 0x01, 0x02, 0x03, 0x04]))).toBe(false)
		expect(patchContents(bytes, placeholder, new Uint8Array([0xab, 0x01]))).toBe(true)

		const text = new TextDecoder().decode(bytes)

		expect(text).toContain(`/ByteRange[0 ${String(range[1])} ${String(range[2])} ${String(range[3])}`)
		expect(text).toContain("/Contents<AB010000>")
	})

	it("refuses an encrypted or resized /Contents, a duplicate key and an object outside the appended revision", () => {
		const prefix = "%PDF-1.7\n"

		expect(() => locatePlaceholder(ascii(prefix + object("5A3F09C1")), 7, prefix.length, 4)).toThrow(PdfPlaceholderError)
		expect(() => locatePlaceholder(ascii(prefix + object("0".repeat(10))), 7, prefix.length, 4)).toThrow(PdfPlaceholderError)
		expect(() => locatePlaceholder(ascii(prefix + object("0".repeat(8), "/Contents<00>")), 7, prefix.length, 4)).toThrow(
			PdfPlaceholderError
		)
		expect(() => locatePlaceholder(ascii(object("0".repeat(8)) + "trailer\n"), 7, 40, 4)).toThrow(PdfPlaceholderError)
	})

	it(
		"keeps the appearance upright on a rotated page",
		async () => {
			const source = new mupdf.PDFDocument(signedFixture("unsigned.pdf"))

			source.findPage(0).put("Rotate", 90)

			const signed = await signBytes(source.saveToBuffer("").asUint8Array().slice(), await loadIdentity("rsa2048"), {
				placement: { kind: "rect", page: 0, rect: [100, 100, 400, 200] }
			})
			const widget = new mupdf.PDFDocument(signed.slice())
				.loadPage(0)
				.getWidgets()
				.find(item => item.getName() === "Signature2")

			expect(widget?.getObject().get("AP", "N", "Matrix").toString()).toBe("[0 1 -1 0 0 0]")
			expect(widget?.getObject().get("AP", "N", "BBox").toString()).toBe("[0 0 300 100]")
			expect((await verifySigned(signed)).signatures[0]?.state).toBe("unchanged")
		},
		budget(30_000)
	)
})

function fail(): never {
	throw new Error("missing")
}
