import * as mupdf from "mupdf"
import { describe, expect, it } from "vitest"
import { buildPdfCms, type PdfSignatureInfo } from "../core/pdfsign"
import { cmsCapacity } from "../core/pdfsign/cmsBuild"
import { createPdfDigest } from "../dom/pdfedit/digest"
import { addPdfSignatureField, signPdfDocument } from "../dom/pdfedit/sign"
import { loadIdentity, signBytes, signingSubtle, signRequest } from "./pdfSignCreateFixtures"
import { signedFixture as fixture, verifyBytes } from "./pdfSignFixtures"

// Changes after a signature to the form dictionary (its own object or inline in the catalog), to a /Fields array that
// is its own object, and to the document information.

// Object numbers of unsigned.pdf.
const PAGE = 3
const NAME_FIELD = 8
const INFO = 9

type Edit = (document: mupdf.PDFDocument) => void

const root = (document: mupdf.PDFDocument): mupdf.PDFObject => document.getTrailer().get("Root")
const form = (document: mupdf.PDFDocument): mupdf.PDFObject => root(document).get("AcroForm")
const info = (document: mupdf.PDFDocument): mupdf.PDFObject => document.getTrailer().get("Info")

function edited(bytes: Uint8Array, edit: Edit, options: string): Uint8Array {
	const document = new mupdf.PDFDocument(bytes.slice())

	edit(document)

	const out = document.saveToBuffer(options).asUint8Array().slice()

	document.destroy()

	return out
}

// unsigned.pdf, changed by `edit`, written whole and signed.
async function signed(edit: Edit, options = ""): Promise<Uint8Array> {
	return signBytes(edited(fixture("unsigned.pdf"), edit, options), await loadIdentity("rsa2048"))
}

async function first(bytes: Uint8Array): Promise<PdfSignatureInfo | undefined> {
	return (await verifyBytes(bytes)).signatures[0]
}

async function changesAfter(bytes: Uint8Array, edit: Edit): Promise<PdfSignatureInfo["changes"] | undefined> {
	return (await first(edited(bytes, edit, "incremental")))?.changes
}

const SIGNATURE = { allowed: true, kinds: ["signature"] }
const CONTENT = { allowed: false, kinds: ["content"] }
const NOTHING = { allowed: true, kinds: [] }

const keep: Edit = () => undefined

const inlineForm: Edit = document => {
	const inline = document.newDictionary()

	form(document)
		.resolve()
		.forEach((value, key) => {
			inline.put(key, value)
		})
	root(document).put("AcroForm", inline)
}

const ownFields: Edit = document => {
	form(document).put("Fields", document.addObject(form(document).get("Fields")))
}

const inlineFormOwnFields: Edit = document => {
	inlineForm(document)
	ownFields(document)
}

const textField = (document: mupdf.PDFDocument): mupdf.PDFObject => {
	const field = document.newDictionary()

	field.put("FT", document.newName("Tx"))
	field.put("T", document.newString("Added"))

	return field
}

const SHAPES: readonly (readonly [string, Edit])[] = [
	["a form of its own", keep],
	["an inline form", inlineForm],
	["a form with its own fields array", ownFields],
	["an inline form with its own fields array", inlineFormOwnFields]
]

describe.each(SHAPES)("%s changed after signing", (_, shape) => {
	it("allows a second signature", async () => {
		const once = await signed(shape)
		const report = await verifyBytes(await signBytes(once, await loadIdentity("p256")))

		expect(report.signatures.map(signature => [signature.state, signature.changes])).toEqual([
			["changed", SIGNATURE],
			["unchanged", null]
		])
	})

	it("forbids a second signature under a certification without changes", async () => {
		const bytes = edited(fixture("unsigned.pdf"), shape, "")
		const certified = await signBytes(bytes, await loadIdentity("rsa2048"), { certify: 1 })
		const changes = await changesAfter(certified, document => {
			const field = document.newDictionary()

			field.put("FT", document.newName("Sig"))
			field.put("T", document.newString("Later"))
			form(document).get("Fields").push(document.addObject(field))
		})

		expect(changes).toEqual({ allowed: false, kinds: ["signature"] })
	})

	it.each<readonly [string, Edit]>([
		["a removed field", document => form(document).get("Fields").delete(1)],
		[
			"a new field that is no signature",
			document =>
				form(document)
					.get("Fields")
					.push(document.addObject(textField(document)))
		],
		["a new field written inline", document => form(document).get("Fields").push(textField(document))],
		["an unknown key", document => form(document).put("XFA", document.newString("<xdp/>"))]
	])("reports %s as content", async (_name, edit) => {
		expect(await changesAfter(await signed(shape), edit)).toEqual(CONTENT)
	})
})

describe("the form's own place", () => {
	it.each<readonly [string, Edit, Edit]>([
		[
			"an inline form moved to its own object",
			inlineForm,
			document => root(document).put("AcroForm", document.addObject(form(document)))
		],
		["a form of its own moved inline", keep, inlineForm],
		["a form pointed at another object", keep, document => root(document).put("AcroForm", document.addObject(form(document).resolve()))]
	])("reports %s as content", async (_name, shape, edit) => {
		expect((await changesAfter(await signed(shape), edit))?.kinds).toContain("content")
	})

	// Signed while the catalog had no form: only the later form makes the signature a field.
	it("reports an added inline form as content", async () => {
		const bytes = fixture("unsigned.pdf")
		const identity = await loadIdentity("rsa2048")
		const capacity = cmsCapacity(identity)
		const document = new mupdf.PDFDocument(bytes.slice())
		const draft = addPdfSignatureField(mupdf, document, signRequest({ capacity }))

		root(document).delete("AcroForm")

		const revision = await signPdfDocument(mupdf, document, draft, {
			baseLength: bytes.length,
			password: null,
			capacity,
			digest: identity.scheme.digest,
			createDigest: createPdfDigest,
			sign: digest => buildPdfCms(identity, digest, signingSubtle)
		})
		const formless = revision.bytes.slice()

		revision.destroy()
		document.destroy()

		const changes = await changesAfter(formless, target => {
			const added = target.newDictionary()
			const fields = target.newArray()

			fields.push(target.newIndirect(PAGE).get("Annots", 2))
			added.put("Fields", fields)
			root(target).put("AcroForm", added)
		})

		expect(changes).toEqual(CONTENT)
	})

	it.each<readonly [string, Edit]>([
		["removed", document => form(document).get("Fields").delete(2)],
		["changed", document => form(document).get("Fields").get(2).put("V", "Mallory")]
	])("reports an inline field %s in the fields as content", async (_name, edit) => {
		const bytes = await signed(document => {
			form(document).get("Fields").push(textField(document))
		})

		expect(await changesAfter(bytes, edit)).toEqual(CONTENT)
	})
})

describe("a fields array of its own", () => {
	const addSignature: Edit = document => {
		const field = document.newDictionary()

		field.put("FT", document.newName("Sig"))
		field.put("T", document.newString("Later"))
		form(document).get("Fields").push(document.addObject(field))
	}

	it("allows a new signature field in it", async () => {
		expect(await changesAfter(await signed(ownFields), addSignature)).toEqual(SIGNATURE)
	})

	it("reports the change as content when the signed document uses the array elsewhere", async () => {
		const bytes = await signed(document => {
			ownFields(document)
			document.newIndirect(PAGE).get("Resources").put("ColorSpace", form(document).get("Fields"))
		})

		expect(await changesAfter(bytes, addSignature)).toEqual({ allowed: false, kinds: ["content"] })
	})

	it("reports the change as content when the form no longer lists that array", async () => {
		const changes = await changesAfter(await signed(ownFields), document => {
			const replacement = document.newArray()

			form(document)
				.get("Fields")
				.forEach(field => {
					replacement.push(field)
				})
			addSignature(document)
			form(document).put("Fields", document.addObject(replacement))
		})

		expect(changes).toEqual(CONTENT)
	})
})

describe("the document information changed after signing", () => {
	const saved: Edit = document => {
		info(document).put("ModDate", document.newString("D:20261201120000Z"))
		info(document).put("Producer", document.newString("Another writer"))
	}

	it.each([
		["a cross-reference table", ""],
		["cross-reference streams", "objstms"]
	])("allows a new modification date and producer (%s)", async (_name, options) => {
		const bytes = await signed(keep, options)

		expect(await changesAfter(bytes, saved)).toEqual(NOTHING)
		expect(await changesAfter(edited(bytes, saved, "incremental"), saved)).toEqual(NOTHING)
	})

	it("allows them next to a second signature and a filled field", async () => {
		const bytes = await signed(keep)
		const again = await signBytes(edited(bytes, saved, "incremental"), await loadIdentity("p256"))

		expect((await first(again))?.changes).toEqual(SIGNATURE)
		expect(
			await changesAfter(bytes, document => {
				saved(document)
				document.newIndirect(NAME_FIELD).put("V", document.newString("Ada"))
			})
		).toEqual({ allowed: true, kinds: ["form"] })
	})

	it.each<readonly [string, Edit]>([
		["another title", document => info(document).put("Title", document.newString("Another title"))],
		["a removed producer", document => info(document).delete("Producer")],
		["a producer that is no string", document => info(document).put("Producer", document.newDictionary())],
		["a date in another object", document => info(document).put("ModDate", document.addObject(document.newString("D:2026")))],
		["another object", document => document.getTrailer().put("Info", document.addObject(info(document).resolve()))]
	])("reports %s as content", async (_name, edit) => {
		const changes = await changesAfter(await signed(keep), document => {
			saved(document)
			edit(document)
		})

		expect(changes).toEqual(CONTENT)
	})

	it("reports information added to a document signed without any as content", async () => {
		const bytes = await signed(document => {
			document.getTrailer().delete("Info")
		})
		const changes = await changesAfter(bytes, document => {
			const added = document.newDictionary()

			added.put("ModDate", document.newString("D:20261201120000Z"))

			// The trailer that is saved exists once the document changed.
			const addedRef = document.addObject(added)

			document.getTrailer().put("Info", addedRef)
		})

		expect(changes).toEqual(CONTENT)
	})

	it.each<readonly [string, Edit]>([
		["page resources", document => document.newIndirect(PAGE).get("Resources").put("Font", document.newIndirect(INFO))],
		["a page's drawing", document => document.newIndirect(PAGE).put("Contents", document.newIndirect(INFO))],
		["an annotation", document => document.newIndirect(PAGE).get("Annots").push(document.newIndirect(INFO))]
	])("reports the change as content when the information is also %s", async (_name, edit) => {
		expect(await changesAfter(await signed(edit), saved)).toEqual(CONTENT)
	})
})
