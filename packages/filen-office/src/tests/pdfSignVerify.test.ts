import { readdirSync } from "node:fs"
import * as mupdf from "mupdf"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { PdfSignatureInfo } from "../core/pdfsign"
import { createPdfDigest } from "../dom/pdfedit/digest"
import { pdfSignatureFields } from "../dom/pdf/signatureFields"
import { verifyPdfSignatures } from "../dom/pdfedit/verify"
import { PdfEngineRefusal } from "../dom/pdfedit/context"
import { startEngine, stopEngines } from "./pdfedit/harness"
import { linearizedPdf, loadIdentity, signBytes, verifySigned } from "./pdfSignCreateFixtures"
import { nodeSubtle, signedFixture as fixture, verifyBytes, withIndefiniteContents } from "./pdfSignFixtures"
import { budget } from "./timing"

async function only(name: string): Promise<PdfSignatureInfo> {
	const report = await verifyBytes(fixture(name))

	expect(report.signatures).toHaveLength(1)

	const [signature] = report.signatures

	if (signature === undefined) throw new Error("no signature")

	return signature
}

describe("verifyPdfSignatures", () => {
	it("reports no signatures for an unsigned file", async () => {
		expect((await verifyBytes(fixture("unsigned.pdf"))).signatures).toEqual([])
	})

	it.each([
		["approval-rsa.pdf", "RSA 2048", "SHA-256"],
		["approval-pkcs7.pdf", "RSA 2048", "SHA-256"],
		["approval-rsa-sha512.pdf", "RSA 2048", "SHA-512"],
		["approval-pss.pdf", "RSA-PSS 2048", "SHA-256"],
		["approval-p256.pdf", "ECDSA P-256", "SHA-256"],
		["approval-p384.pdf", "ECDSA P-384", "SHA-384"],
		["approval-p521.pdf", "ECDSA P-521", "SHA-512"],
		["approval-ed25519.pdf", "Ed25519", "SHA-512"],
		["approval-selfsigned.pdf", "RSA 2048", "SHA-256"]
	])("%s is unchanged since signing", async (name, algorithm, digest) => {
		const signature = await only(name)

		expect(signature).toMatchObject({ state: "unchanged", algorithm, digest, field: "Signature1", page: 0, revision: 2, changes: null })
		expect(signature.rect).toEqual([72, 600, 272, 660])
		expect(signature.signedLength).toBe(fixture(name).length)
		expect(signature.claimedTime).toBe(Date.UTC(2026, 0, 1, 12))
	})

	it("describes the signer and its chain", async () => {
		const signature = await only("approval-rsa.pdf")

		expect(signature.signer).toMatchObject({ commonName: "rsa2048 signer", organization: "Filen Fixtures", selfSigned: false })
		expect(signature.chain.map(cert => cert.commonName)).toEqual(["rsa2048 signer", "Fixture Root CA"])
		expect(signature.chain[1]?.selfSigned).toBe(true)
		expect(signature).toMatchObject({ name: "Fixture Signer", reason: "Approval", expiredAtClaimedTime: false })
		expect((await only("approval-selfsigned.pdf")).signer?.selfSigned).toBe(true)
	})

	it("verifies a signature whose CMS uses indefinite lengths", async () => {
		const bytes = withIndefiniteContents(fixture("approval-rsa.pdf"))

		expect(new TextDecoder("latin1").decode(bytes)).toContain("/Contents <308006092a864886f70d010702a0803080")

		const report = await verifyBytes(bytes)

		expect(report.signatures[0]).toMatchObject({ state: "unchanged", algorithm: "RSA 2048", digest: "SHA-256" })
	})

	it("flags a certificate expired at the claimed time without failing the signature", async () => {
		expect(await only("approval-expired.pdf")).toMatchObject({
			state: "unchanged",
			expiredAtClaimedTime: true,
			notYetValidAtClaimedTime: false
		})
	})

	it("shows a signature timestamp's time and verifies document timestamps", async () => {
		const stamped = await only("approval-timestamped.pdf")

		expect(stamped.state).toBe("unchanged")
		expect(stamped.timestampTime).toBeTypeOf("number")
		expect(await only("doc-timestamp.pdf")).toMatchObject({
			kind: "timestamp",
			state: "unchanged",
			signer: { commonName: "tsa signer" }
		})
	})

	it("cannot check a Brainpool signature", async () => {
		expect(await only("approval-brainpool.pdf")).toMatchObject({ state: "unverifiable", unverifiableReason: "algorithm" })
	})

	it.each([
		["tampered-in-range.pdf", "digestMismatch"],
		["gap-wider-than-contents.pdf", "contentsGap"],
		["range-not-at-eof.pdf", "notAtRevisionEnd"],
		["two-signer-infos.pdf", "signerCount"],
		["sha1.pdf", "weakDigest"],
		["rsa1024.pdf", "weakKey"],
		["wrapping.pdf", "contentsGap"]
	])("%s is invalid (%s)", async (name, reason) => {
		expect(await only(name)).toMatchObject({ state: "invalid", invalidReason: reason })
	})

	it("rejects a signature dictionary a later revision redefined", async () => {
		// The new dictionary's range covers the whole file.
		expect(await only("isa-redefined-sig.pdf")).toMatchObject({ state: "invalid", invalidReason: "dictionaryChanged" })
	})

	it("rejects a redefined signature dictionary that keeps the signed range", async () => {
		const text = new TextDecoder("latin1").decode(fixture("isa-redefined-sig.pdf"))
		const [signed = "", redefined = ""] = text.match(/\/ByteRange \[[^\]]*\]/g) ?? []
		const at = text.lastIndexOf(redefined)
		const kept = signed.replace(/ (\d+)\]/, (_, length: string) => ` ${length.padStart(5)}]`)

		expect(kept).toHaveLength(redefined.length)

		const bytes = Uint8Array.from(text.slice(0, at) + kept + text.slice(at + redefined.length), char => char.charCodeAt(0))
		const [signature] = (await verifyBytes(bytes)).signatures

		expect(signature).toMatchObject({ state: "invalid", invalidReason: "dictionaryChanged" })
	})

	it.each([
		["certified-p1.pdf", 1],
		["certified-p2.pdf", 2],
		["certified-p3.pdf", 3]
	])("%s certifies at level %i", async (name, level) => {
		expect(await only(name)).toMatchObject({ state: "unchanged", certification: level })
	})

	it.each([
		["approval-filled.pdf", true, ["form"]],
		["approval-annotated.pdf", true, ["annotation"]],
		["approval-content-changed.pdf", false, ["content"]],
		["certified-p1-filled.pdf", false, ["form"]],
		["certified-p2-filled.pdf", true, ["form"]],
		["certified-p3-filled.pdf", true, ["form"]],
		["certified-p1-annotated.pdf", false, ["annotation"]],
		["certified-p2-annotated.pdf", false, ["annotation"]],
		["certified-p3-annotated.pdf", true, ["annotation"]],
		["fieldmdp-locked-filled.pdf", false, ["form"]],
		["shadow-hide-replace.pdf", false, ["content"]],
		["appended-without-xref.pdf", false, ["content"]],
		["approval-annotation-edited.pdf", true, ["annotation"]],
		["certified-p3-annotated-filled.pdf", true, ["form", "annotation"]]
	])("%s changed after signing (allowed: %s)", async (name, allowed, kinds) => {
		const signature = await only(name)

		expect(signature.state).toBe("changed")
		expect(signature.changes).toEqual({ allowed, kinds })
		expect(signature.signedLength).toBeLessThan(fixture(name).length)
	})

	it.each(["new-root-annotated.pdf", "certified-p1-new-root.pdf"])(
		"%s: a new catalog and page tree behind one annotation edit is a change nobody allowed",
		async name => {
			const signature = await only(name)

			expect(signature.state).toBe("changed")
			expect(signature.changes?.allowed).toBe(false)
			expect(signature.changes?.kinds).toContain("content")
		}
	)

	// Roles come from the signed revision: an object counts as an annotation (or an annotation's appearance) only when
	// the signed revision made it one and no page draws it as content.
	it.each([
		"ap-repointed-content.pdf",
		"ap-shared-with-content.pdf",
		"font-type-annot.pdf",
		"font-rect.pdf",
		"font-listed-as-annotation.pdf",
		"contents-array-appended.pdf",
		"pages-listed-as-annotation.pdf",
		"shadow-missing-object.pdf",
		"shadow-missing-resource.pdf"
	])("%s: content disguised as an annotation change is a change nobody allowed", async name => {
		const signature = await only(name)

		expect(signature.state).toBe("changed")
		expect(signature.changes?.allowed).toBe(false)
		expect(signature.changes?.kinds).toContain("content")
	})

	// MuPDF's own check of the locks has the last word on a revision it rejects for something other than annotations.
	it("lets MuPDF's change check veto a revision without annotation changes", async () => {
		const bytes = fixture("certified-p3-annotated-filled.pdf")
		// MuPDF names the first version it rejects, newest first: 2 is the annotating revision, 1 the filling one.
		const withHistory = async (history: number): Promise<PdfSignatureInfo | undefined> => {
			const document = new mupdf.PDFDocument(bytes)
			const disagreeing = new Proxy(document, {
				get: (target, key) => (key === "validateChangeHistory" ? () => history : Reflect.get(target, key, target))
			})
			const report = await verifyPdfSignatures(
				disagreeing,
				{ length: bytes.length, read: (offset, length) => Promise.resolve(bytes.slice(offset, offset + length)) },
				{
					subtle: nodeSubtle,
					createDigest: createPdfDigest,
					openRevision: length => new mupdf.PDFDocument(bytes.slice(0, length)),
					now: Date.UTC(2026, 6, 1)
				}
			)

			document.destroy()

			return report.signatures[0]
		}

		expect((await withHistory(2))?.changes).toEqual({ allowed: true, kinds: ["form", "annotation"] })
		expect((await withHistory(1))?.changes).toEqual({ allowed: false, kinds: ["form", "annotation"] })
	})

	it("compares a rewritten stream's raw bytes, only when the lengths agree, and frees both copies", async () => {
		const rewritten = async (data: string): Promise<{ readonly report: PdfSignatureInfo | undefined; readonly compared: number }> => {
			const document = new mupdf.PDFDocument(fixture("approval-rsa.pdf"))

			document.newIndirect(4).writeRawStream(data)

			const bytes = document.saveToBuffer("incremental").asUint8Array().slice()

			document.destroy()

			const read = vi.spyOn(mupdf.PDFObject.prototype, "readRawStream")
			const destroy = vi.spyOn(mupdf.Buffer.prototype, "destroy")
			const view = vi.spyOn(mupdf.Buffer.prototype, "asUint8Array")

			try {
				const report = (await verifyBytes(bytes)).signatures[0]
				const buffers = read.mock.results.map(result => result.value as unknown)

				expect(buffers).toHaveLength(2)
				expect(buffers.every(buffer => destroy.mock.contexts.includes(buffer))).toBe(true)

				return { report, compared: view.mock.contexts.filter(buffer => buffers.includes(buffer)).length }
			} finally {
				read.mockRestore()
				destroy.mockRestore()
				view.mockRestore()
			}
		}

		const same = await rewritten("BT /F1 24 Tf 72 760 Td (Signed fixture) Tj ET")
		const tampered = await rewritten("BT /F1 24 Tf 72 760 Td (Signed fixturX) Tj ET")
		const longer = await rewritten("BT /F1 24 Tf 72 760 Td (Signed fixture, changed) Tj ET")

		expect(same.report?.changes).toEqual({ allowed: true, kinds: [] })
		expect(same.compared).toBe(2)
		// Same length, other bytes: the page's content changed.
		expect(tampered.report?.changes).toEqual({ allowed: false, kinds: ["content"] })
		expect(tampered.compared).toBe(2)
		expect(longer.report?.changes).toEqual({ allowed: false, kinds: ["content"] })
		expect(longer.compared).toBe(0)
	})

	it("reads the certification from the revision the certifying signature signed, not a later catalog", async () => {
		expect(await only("certified-p1-new-root.pdf")).toMatchObject({ certification: 1 })
	})

	it("judges each of two signatures against what came after it", async () => {
		const report = await verifyBytes(fixture("two-signatures.pdf"))
		const [first, second] = report.signatures

		expect(report.revisions).toBe(4)
		expect(first).toMatchObject({
			field: "Signature1",
			state: "changed",
			changes: { allowed: true, kinds: ["signature"] },
			revision: 2
		})
		expect(second).toMatchObject({ field: "Signature2", state: "unchanged", algorithm: "ECDSA P-256", revision: 4 })
	})

	it("counts a linearized file's revisions as MuPDF does", async () => {
		const identity = await loadIdentity("p256")
		const signed = await signBytes(linearizedPdf(), identity)
		const twice = await signBytes(signed, identity, { placement: { kind: "rect", page: 0, rect: [20, 20, 200, 80] } })

		for (const [bytes, revisions] of [
			[signed, [2]],
			[twice, [2, 3]]
		] as const) {
			const document = new mupdf.PDFDocument(bytes.slice())
			const report = await verifySigned(bytes)

			expect(document.wasRepaired()).toBe(false)
			expect(report.revisions).toBe(document.countVersions())
			expect(report.signatures.map(signature => signature.revision)).toEqual(revisions)

			document.destroy()
		}
	})

	it("opens the signed revision as a byte prefix that verifies unchanged", async () => {
		const bytes = fixture("approval-content-changed.pdf")
		const { signedLength } = await only("approval-content-changed.pdf")
		const report = await verifyBytes(bytes.slice(0, signedLength))

		expect(report.signatures[0]?.state).toBe("unchanged")
	})

	it("trusts nothing when a second parser sees other signature fields", async () => {
		const bytes = fixture("approval-rsa.pdf")
		const range = (await verifyBytes(bytes)).signatures[0]?.signedLength ?? 0
		const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 })
		const document = await task.promise
		const hints = pdfSignatureFields(await document.getSignatures()) ?? []
		const agree = await verifyBytes(bytes, { expectedFields: hints })
		const differ = await verifyBytes(bytes, { expectedFields: [...hints, { name: "Hidden", byteRange: [0, 1, 3, 1] }] })
		const moved = await verifyBytes(bytes, {
			expectedFields: hints.map(hint => ({ ...hint, byteRange: [0, 1, 3, range - 3] as const }))
		})
		const unknown = await verifyBytes(bytes, { expectedFields: null })

		await task.destroy()
		expect(unknown.signatures[0]).toMatchObject({ state: "unverifiable", unverifiableReason: "parserMismatch" })

		expect(agree.signatures[0]?.state).toBe("unchanged")
		expect(differ.signatures[0]).toMatchObject({ state: "unverifiable", unverifiableReason: "parserMismatch" })
		expect(moved.signatures[0]).toMatchObject({ state: "unverifiable", unverifiableReason: "parserMismatch" })
	})

	it("reads failures as unverifiable, never valid", async () => {
		const bytes = fixture("approval-rsa.pdf")
		const document = new mupdf.PDFDocument(bytes)
		const report = await verifyPdfSignatures(
			document,
			{ length: bytes.length, read: () => Promise.reject(new Error("offline")) },
			{
				subtle: nodeSubtle,
				createDigest: createPdfDigest,
				openRevision: length => new mupdf.PDFDocument(bytes.slice(0, length))
			}
		)

		expect(report.signatures[0]).toMatchObject({ state: "unverifiable", unverifiableReason: "readFailed" })
	})

	// pdf.js reads the same fields from every fixture, so the cross-check passes on honest files.
	it.each(readdirSync(new URL("fixtures/pdfsign/", import.meta.url)).filter(name => name.endsWith(".pdf")))(
		"pdf.js agrees on %s",
		async name => {
			const bytes = fixture(name)
			const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 })
			const document = await task.promise
			const expectedFields = pdfSignatureFields(await document.getSignatures())

			await task.destroy()

			const report = await verifyBytes(bytes, { expectedFields })

			expect(report.signatures.every(signature => signature.unverifiableReason !== "parserMismatch")).toBe(true)
		}
	)
})

describe("the digests of several signatures", () => {
	const pdfs = readdirSync(new URL("fixtures/pdfsign/", import.meta.url)).filter(name => name.endsWith(".pdf"))

	// Verifies `bytes`, with every range asked of the source and every digest created.
	async function traced(bytes: Uint8Array, options: { readonly sharedDigestBytes?: number; readonly failPast?: number } = {}) {
		const document = new mupdf.PDFDocument(bytes.slice())
		const reads: [number, number][] = []
		const digests: (number | undefined)[] = []
		// How many reads came before each digest.
		const readsBefore: number[] = []
		const report = await verifyPdfSignatures(
			document,
			{
				length: bytes.length,
				read: (offset, length) => {
					reads.push([offset, length])

					// Fails once the signed bytes are being hashed.
					return digests.length > 0 && offset + length > (options.failPast ?? Infinity)
						? Promise.reject(new Error("offline"))
						: Promise.resolve(bytes.slice(offset, offset + length))
				}
			},
			{
				subtle: nodeSubtle,
				createDigest: (name, length) => {
					digests.push(length)
					readsBefore.push(reads.length)

					return createPdfDigest(name, length)
				},
				openRevision: length => new mupdf.PDFDocument(bytes.slice(0, length)),
				now: Date.UTC(2026, 6, 1),
				...(options.sharedDigestBytes === undefined ? {} : { sharedDigestBytes: options.sharedDigestBytes })
			}
		)

		document.destroy()

		const covering = (at: number, list: readonly [number, number][]): number =>
			list.filter(([offset, length]) => offset <= at && at < offset + length).length

		return {
			report,
			digests,
			readsOf: (at: number) => covering(at, reads),
			readsOfBeforeDigests: (at: number) => readsBefore.map(count => covering(at, reads.slice(0, count)))
		}
	}

	// approval-rsa.pdf with `count` signature fields more, all with its signature dictionary as their value.
	function sharedValue(count: number): Uint8Array {
		const document = new mupdf.PDFDocument(fixture("approval-rsa.pdf"))
		const fields = document.getTrailer().get("Root", "AcroForm", "Fields")
		const value = fields.get(0, "V")

		for (let i = 0; i < count; i++) {
			const field = document.newDictionary()

			field.put("FT", document.newName("Sig"))
			field.put("T", document.newString(`Copy${String(i)}`))
			field.put("V", value)
			fields.push(document.addObject(field))
		}

		const bytes = document.saveToBuffer("incremental").asUint8Array().slice()

		document.destroy()

		return bytes
	}

	it("reads the signed bytes once for all of them past the threshold, once each below it", async () => {
		const bytes = fixture("two-signatures.pdf")
		const each = await traced(bytes)
		const shared = await traced(bytes, { sharedDigestBytes: 0 })

		// A byte near the start, which only the digests read.
		expect(each.readsOf(20)).toBe(2)
		expect(each.digests.every(length => length !== undefined)).toBe(true)
		expect(shared.readsOf(20)).toBe(1)
		expect(shared.digests).toEqual([undefined, undefined])
		expect(shared.report).toEqual(each.report)
	})

	it.each(pdfs)("reports the same for %s either way", async name => {
		const bytes = fixture(name)

		expect((await traced(bytes, { sharedDigestBytes: 0 })).report).toEqual((await traced(bytes)).report)
	})

	it("keeps a signature whose bytes were read before a read failed", async () => {
		const bytes = fixture("two-signatures.pdf")
		const { report } = await traced(bytes)
		const failed = await traced(bytes, { sharedDigestBytes: 0, failPast: report.signatures[0]?.signedLength ?? 0 })

		expect(failed.report.signatures[0]).toEqual(report.signatures[0])
		expect(failed.report.signatures[1]).toMatchObject({ state: "unverifiable", unverifiableReason: "readFailed" })
	})

	it("reads a small file's signatures one after the other, so that no two /Contents are held at once", async () => {
		const bytes = sharedValue(3)
		const { report, digests, readsOfBeforeDigests } = await traced(bytes)
		const gap = Number(/\/ByteRange\s*\[\s*0\s+(\d+)/.exec(new TextDecoder("latin1").decode(bytes))?.[1])

		expect(report.signatures.map(signature => signature.signer?.commonName)).toEqual(Array(4).fill("rsa2048 signer"))
		expect(digests).toHaveLength(4)
		// The file's tail, read for its cross-reference table, covers the gap once.
		expect(readsOfBeforeDigests(gap + 1)).toEqual([2, 3, 4, 5])
	})

	it(
		"bounds how many signatures share a read",
		async () => {
			const bytes = sharedValue(32)
			const each = await traced(bytes)
			const shared = await traced(bytes, { sharedDigestBytes: 0 })

			expect(shared.digests.filter(length => length === undefined)).toHaveLength(32)
			expect(shared.digests).toHaveLength(33)
			expect(shared.report).toEqual(each.report)
		},
		budget(20_000)
	)

	it("hashes nothing for a signature refused by its format", async () => {
		const identity = await loadIdentity("p256")
		const sign = (bytes: Uint8Array, y: number) =>
			signBytes(bytes, identity, { placement: { kind: "rect", page: 0, rect: [320, y, 520, y + 60] } })
		const { report, digests } = await traced(await sign(await sign(fixture("sha1.pdf"), 100), 200), { sharedDigestBytes: 0 })

		expect(report.signatures.map(signature => signature.invalidReason ?? signature.state)).toEqual([
			"weakDigest",
			"changed",
			"unchanged"
		])
		expect(digests).toEqual([undefined, undefined])
	})

	it(
		"verifies signatures past 16 MiB, where a 32-bit float rounds their offsets",
		async () => {
			const identity = await loadIdentity("rsa2048")
			const padding = 17 * 1024 * 1024
			const document = new mupdf.PDFDocument(fixture("unsigned.pdf"))

			document.findPage(0).put("Padding", document.addRawStream(new Uint8Array(padding), document.newDictionary()))

			const unsigned = document.saveToBuffer("").asUint8Array().slice()

			document.destroy()

			const gapOf = (bytes: Uint8Array): number =>
				Number(/\/ByteRange\s*\[\s*0\s+(\d+)/.exec(new TextDecoder("latin1").decode(bytes.subarray(padding)))?.[1])
			let signed = await signBytes(unsigned, identity)

			// Odd: no 32-bit float past 2^24 is.
			if (gapOf(signed) % 2 === 0) signed = await signBytes(new Uint8Array(await new Blob([unsigned, "\n"]).arrayBuffer()), identity)

			expect(gapOf(signed)).toBeGreaterThan(2 ** 24)
			expect(gapOf(signed) % 2).toBe(1)

			const bytes = await signBytes(signed, identity, { placement: { kind: "rect", page: 0, rect: [20, 20, 200, 80] } })

			expect((await verifySigned(bytes)).signatures.map(signature => [signature.state, signature.unverifiableReason])).toEqual([
				["changed", null],
				["unchanged", null]
			])
			expect((await traced(bytes)).readsOf(8 * 1024 * 1024)).toBe(1)
		},
		budget(60_000)
	)
})

describe("verifying a file with a password to open", () => {
	afterEach(stopEngines)

	const PASSWORD = "open"

	// Encrypted with a user password, signed, then a form field filled: a change the signature allows, whose strings a
	// revision read undecrypted would show as changed everywhere.
	async function signedThenFilled(): Promise<Uint8Array> {
		const source = new mupdf.PDFDocument(fixture("unsigned.pdf"))
		const encrypted = source.saveToBuffer(`encrypt=aes-256,user-password=${PASSWORD},owner-password=owner`).asUint8Array().slice()

		source.destroy()

		const signed = await signBytes(encrypted, await loadIdentity("rsa2048"), {}, { password: PASSWORD })
		const document = new mupdf.PDFDocument(signed.slice())

		document.authenticatePassword(PASSWORD)

		const field = document
			.loadPage(0)
			.getWidgets()
			.find(item => item.getName() === "Name")

		field?.setTextValue("Ada")
		field?.update()

		const filled = document.saveToBuffer("incremental").asUint8Array().slice()

		document.destroy()

		return filled
	}

	it(
		"opens the signed revision with the document's password in the engine",
		async () => {
			const bytes = await signedThenFilled()
			const engine = startEngine(bytes)

			expect(await engine.open(PASSWORD)).toMatchObject({ status: "open" })

			const fields = await engine.client.call("signatureHints", {})
			const report = await engine.client.call("verifySignatures", { fields })

			expect(report.signatures.map(signature => [signature.state, signature.changes])).toEqual([
				["changed", { allowed: true, kinds: ["form"] }]
			])
		},
		budget(60_000)
	)

	it("reports a signature whose revision stays locked as unverifiable", async () => {
		const bytes = await signedThenFilled()
		const document = new mupdf.PDFDocument(bytes.slice())

		document.authenticatePassword(PASSWORD)

		const report = await verifyPdfSignatures(
			document,
			{ length: bytes.length, read: (offset, length) => Promise.resolve(bytes.slice(offset, offset + length)) },
			{
				subtle: nodeSubtle,
				createDigest: createPdfDigest,
				openRevision: () => {
					throw new PdfEngineRefusal("needsPassword")
				},
				now: Date.UTC(2026, 10, 14)
			}
		)

		document.destroy()

		expect(report.signatures.map(signature => [signature.state, signature.unverifiableReason])).toEqual([
			["unverifiable", "readFailed"]
		])
	})
})
