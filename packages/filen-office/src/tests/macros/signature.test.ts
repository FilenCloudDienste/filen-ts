import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { MACRO_SIGNATURE_LIMITS } from "../../core/macros/limits"
import { locateMacroProject } from "../../core/macros/locate"
import { derElementLength } from "../../core/macros/ovba/derBounds"
import { readOvbaProject, type OvbaProject } from "../../core/macros/ovba/modules"
import {
	contentNormalizedData,
	formsNormalizedData,
	projectNormalizedData,
	readNormalizationInput,
	v3ContentNormalizedData
} from "../../core/macros/ovba/normalize"
import { combineSignatureStates, signatureBanner, signatureBytes, verifyMacroSignatures } from "../../core/macros/ovba/signature"
import type { MacroSignature, MacroSignatureBlob, MacroSignatureState, MacroSource } from "../../core/macros/types"
import { bytesSource } from "../../core/opc"
import { CORPUS_DIR } from "../corpusDir"
import { memorySource, projectLines, projectStreams, type FixtureProject } from "./fixtures/project"
import {
	certificate,
	ecKey,
	fakeRsaSpki,
	macroCryptoDeps,
	nestedSequences,
	rsaKey,
	signatureBlob,
	signatureDer,
	wrapSignature,
	type FixtureKey,
	type FixtureSignature
} from "./fixtures/signature"

const NOW = Date.UTC(2026, 11, 17)

const PROJECT: FixtureProject = {
	modules: [
		{ name: "Module1", kind: "standard", source: 'Attribute VB_Name = "Module1"\r\nSub Hello()\r\n    MsgBox "Hi"\r\nEnd Sub\r\n' },
		{ name: "Module2", kind: "standard", source: 'Attribute VB_Name = "Module2"\r\nPublic X As Long\r\n' }
	]
}

// The same project with one module's code changed.
const TAMPERED: FixtureProject = {
	modules: [PROJECT.modules[0]!, { name: "Module2", kind: "standard", source: 'Attribute VB_Name = "Module2"\r\nPublic X As String\r\n' }]
}

// The same code with a PROJECT stream property changed: covered by V3 only.
const PROJECT_EDITED: FixtureProject = {
	...PROJECT,
	projectLines: projectLines(PROJECT).map(line => (line.startsWith("HelpContextID=") ? 'HelpContextID="1"' : line))
}

interface Read {
	readonly streams: Map<string, Uint8Array>
	readonly project: OvbaProject
	readonly source: MacroSource
}

async function read(fixture: FixtureProject): Promise<Read> {
	const streams = projectStreams(fixture)
	const source = memorySource(streams)
	const result = await readOvbaProject(source)

	if (!result.ok) {
		throw new Error(result.reason)
	}

	return { streams, project: result.project, source }
}

// What each format's signer hashes, for `fixture`.
async function signedData(fixture: FixtureProject, format: "legacy" | "agile" | "v3"): Promise<Uint8Array[]> {
	const { source, project } = await read(fixture)
	const input = await readNormalizationInput(source, project)

	return format === "legacy"
		? [contentNormalizedData(input).data]
		: format === "agile"
			? [contentNormalizedData(input).data, formsNormalizedData(input).data]
			: [v3ContentNormalizedData(input).data, projectNormalizedData(input).data]
}

async function verify(
	fixture: FixtureProject,
	blobs: readonly MacroSignatureBlob[],
	project: "read" | "unreadable" = "read"
): Promise<MacroSignature> {
	const { streams, project: parsed } = await read(fixture)
	const source: MacroSource = { ...memorySource(streams), signatures: blobs }

	return verifyMacroSignatures(source, project === "read" ? parsed : undefined, macroCryptoDeps, { now: NOW })
}

let key: FixtureKey

beforeAll(async () => {
	key = await rsaKey()
})

async function blob(
	format: "legacy" | "agile" | "v3",
	options: Partial<FixtureSignature> = {},
	signedFrom: FixtureProject = PROJECT
): Promise<MacroSignatureBlob> {
	return {
		format,
		bytes: await signatureBlob({
			format,
			signed: await signedData(signedFrom, format),
			key,
			certificate: certificate({ spki: key.spki }),
			...options
		})
	}
}

async function state(fixture: FixtureProject, signature: MacroSignatureBlob | Promise<MacroSignatureBlob>): Promise<MacroSignatureState> {
	return (await verify(fixture, [await signature])).state
}

describe("signature verification", () => {
	// No Office-signed V3 or agile sample confirms those normalized data yet: a match is at most weak and a mismatch
	// cannot be checked, never broken. These fixtures sign the normalizer's own output, so they cannot confirm it.
	it("calls a V3 signature over the project weak while its normalized data is unconfirmed", async () => {
		const result = await verify(PROJECT, [await blob("v3")])

		expect(result.state).toBe("weak")
		expect(result.signatures).toEqual([
			{
				format: "v3",
				state: "weak",
				subjectName: "Fixture Signer",
				issuerName: "CN=Fixture CA",
				notBefore: Date.UTC(2025, 0, 1),
				notAfter: Date.UTC(2030, 0, 1),
				digestAlgorithm: "SHA-256",
				signatureAlgorithm: "RSA 2048"
			}
		])
	})

	it("verifies an ECDSA P-256 signer and the DigSigBlob form", async () => {
		const ec = await ecKey()

		expect(await state(PROJECT, blob("v3", { key: ec, certificate: certificate({ spki: ec.spki }) }))).toBe("weak")
		expect(await state(PROJECT, blob("v3", { blobHeader: true }))).toBe("weak")
		expect(await state(PROJECT, blob("v3", { contentDigest: "SHA-512", signerDigest: "SHA-384" }))).toBe("weak")
		// The hash bare in the DigestInfo rather than in SigDataV1Serialized.
		expect(await state(PROJECT, blob("v3", { sigData: false }))).toBe("weak")
	})

	it("calls legacy and agile signatures weak, however strong their algorithms", async () => {
		expect(await state(PROJECT, blob("legacy"))).toBe("weak")
		// Office's legacy signer digest; the DigestInfo names SHA-1 but the content hash is MD5 (the format's quirk).
		expect(await state(PROJECT, blob("legacy", { signerDigest: "SHA-1", contentDigest: "SHA-1" }))).toBe("weak")
		expect(await state(PROJECT, blob("agile"))).toBe("weak")
		expect(await state(PROJECT, blob("agile", { contentDigest: "SHA-1", signerDigest: "SHA-1" }))).toBe("weak")
	})

	it("calls a V3 signature with a SHA-1 digest weak", async () => {
		expect(await state(PROJECT, blob("v3", { contentDigest: "SHA-1" }))).toBe("weak")
		expect(await state(PROJECT, blob("v3", { signerDigest: "SHA-1" }))).toBe("weak")
	})

	it("reports an MD5 signer as unverifiable, never broken (WebCrypto has no MD5 signatures)", async () => {
		expect(await state(PROJECT, blob("legacy", { signerDigest: "MD5" }))).toBe("unverifiable")
		expect(await state(TAMPERED, blob("legacy", { signerDigest: "MD5" }))).toBe("invalid")
	})

	it("calls a legacy signature broken after a module changed, and cannot check the unconfirmed formats", async () => {
		expect(await state(TAMPERED, blob("legacy"))).toBe("invalid")
		expect(await state(TAMPERED, blob("agile"))).toBe("unverifiable")
		expect(await state(TAMPERED, blob("v3"))).toBe("unverifiable")
	})

	it("calls a signature over other code broken (a signature copied from another file) when its format is confirmed", async () => {
		expect(await state(PROJECT, blob("legacy", {}, TAMPERED))).toBe("invalid")
		expect(await state(PROJECT, blob("v3", {}, TAMPERED))).toBe("unverifiable")
	})

	it("cannot check a V3 signature, and keeps an agile one, when the PROJECT stream changes", async () => {
		expect(await state(PROJECT_EDITED, blob("v3"))).toBe("unverifiable")
		expect(await state(PROJECT_EDITED, blob("agile"))).toBe("weak")
		expect(await state(PROJECT_EDITED, blob("legacy"))).toBe("weak")
	})

	it("calls a damaged signature value broken", async () => {
		expect(await state(PROJECT, blob("v3", { breakSignature: true }))).toBe("invalid")
	})

	it("reports an expired certificate or one not for code signing as a certificate problem", async () => {
		const expired = certificate({ spki: key.spki, notAfter: new Date(Date.UTC(2026, 0, 1)) })
		const future = certificate({ spki: key.spki, notBefore: new Date(Date.UTC(2027, 0, 1)) })
		const noEku = certificate({ spki: key.spki, keyUsages: null })
		const otherEku = certificate({ spki: key.spki, keyUsages: ["1.3.6.1.5.5.7.3.1"] })

		for (const cert of [expired, future, noEku, otherEku]) {
			expect(await state(PROJECT, blob("v3", { certificate: cert }))).toBe("certificateProblem")
			expect(await state(PROJECT, blob("legacy", { certificate: cert }))).toBe("certificateProblem")
		}
	})

	it("refuses oversized and malformed blobs without throwing", async () => {
		const good = await blob("v3")
		const padded = new Uint8Array(MACRO_SIGNATURE_LIMITS.blobBytes + 1)

		padded.set(good.bytes)

		const many = Array.from({ length: MACRO_SIGNATURE_LIMITS.certificatesPerBlob }, (_, i) =>
			certificate({ spki: key.spki, serial: i + 2 })
		)
		const cases: [string, MacroSignatureBlob, MacroSignatureState[]][] = [
			["over 1 MB", { format: "v3", bytes: new Uint8Array(MACRO_SIGNATURE_LIMITS.blobBytes + 1) }, ["invalid"]],
			["a good signature padded past 1 MB", { format: "v3", bytes: padded }, ["invalid"]],
			["empty (the locator's over-cap blob)", { format: "legacy", bytes: new Uint8Array(0) }, ["invalid"]],
			["17 certificates", await blob("v3", { extraCertificates: many }), ["invalid"]],
			["DER nested 65 deep", { format: "v3", bytes: wrapSignature(nestedSequences(65)) }, ["invalid"]],
			["DER nested 10^4 deep", { format: "v3", bytes: wrapSignature(nestedSequences(10_000)) }, ["invalid"]],
			["a wrapper whose offset points outside", { format: "v3", bytes: good.bytes.slice(0, 40) }, ["invalid"]],
			["random bytes", { format: "agile", bytes: Uint8Array.from({ length: 4096 }, (_, i) => (i * 7919) & 0xff) }, ["invalid"]],
			["a truncated signature", { format: "v3", bytes: good.bytes.slice(0, good.bytes.length - 100) }, ["invalid"]]
		]
		for (const [label, signature, expected] of cases) {
			const result = await verify(PROJECT, [signature])

			expect(expected, label).toContain(result.state)
		}
	})

	it("reports a 16384-bit key as unverifiable", async () => {
		const huge = certificate({ spki: fakeRsaSpki(16_384) })

		expect(await state(PROJECT, blob("v3", { certificate: huge }))).toBe("unverifiable")
	})

	it("reports a 1024-bit key as unverifiable", async () => {
		expect(await state(PROJECT, blob("v3", { certificate: certificate({ spki: fakeRsaSpki(1024) }) }))).toBe("unverifiable")
	})

	it("cannot check the signatures of an unreadable project", async () => {
		expect((await verify(PROJECT, [await blob("v3")], "unreadable")).state).toBe("unverifiable")
	})

	it("combines several signatures: any broken one wins, otherwise the strongest", async () => {
		const v3 = await blob("v3")
		const weak = await blob("legacy")
		const unconfirmed = await blob("agile", {}, TAMPERED)
		const broken = await blob("legacy", {}, TAMPERED)

		expect((await verify(PROJECT, [weak, v3])).state).toBe("weak")
		// A mismatch of an unconfirmed format never outranks a good signature as broken.
		expect((await verify(PROJECT, [weak, v3, unconfirmed])).state).toBe("weak")
		expect((await verify(PROJECT, [weak, v3, unconfirmed, broken])).state).toBe("invalid")
		expect(combineSignatureStates(["weak", "valid"])).toBe("valid")
		expect(combineSignatureStates([])).toBe("unsigned")
		expect(combineSignatureStates(["notVerified", "unverifiable", "certificateProblem"])).toBe("certificateProblem")
		expect(combineSignatureStates(["certificateProblem", "weak"])).toBe("weak")
	})

	it("is unsigned without blobs and not verified for an ODF signature", async () => {
		expect((await verify(PROJECT, [])).state).toBe("unsigned")
		expect((await verify(PROJECT, [{ format: "odf", bytes: new Uint8Array(10) }])).state).toBe("notVerified")
	})

	it("never puts the certificate name in the banner model, and sanitizes it in the details", async () => {
		const name = "Microsoft‮ Corporation\u0007"
		const result = await verify(PROJECT, [await blob("v3", { certificate: certificate({ spki: key.spki, commonName: name }) })])
		const banner = signatureBanner(result)

		expect(banner).toEqual({ state: "weak", signed: true })
		expect(JSON.stringify(banner)).not.toContain("Microsoft")
		expect(result.signatures[0]?.subjectName).toBe("Microsoft Corporation")
		expect(signatureBanner({ state: "unsigned", signatures: [] })).toEqual({ state: "unsigned", signed: false })
	})
})

describe("the signature wrapper", () => {
	it("reads the PKCS#7 of a part and of a DigSigBlob stream", async () => {
		const der = await signatureDer({
			format: "v3",
			signed: await signedData(PROJECT, "v3"),
			key,
			certificate: certificate({ spki: key.spki })
		})

		expect(signatureBytes(wrapSignature(der))).toEqual(der)
		expect(signatureBytes(wrapSignature(der, true))).toEqual(der)
		expect(signatureBytes(wrapSignature(der).subarray(0, 30))).toBeUndefined()
	})
})

describe("the DER bounds pre-scan", () => {
	it("accepts nesting up to the limit and refuses one level more", () => {
		expect(derElementLength(nestedSequences(64))).toBe(nestedSequences(64).length)
		expect(derElementLength(nestedSequences(65))).toBeUndefined()
		expect(derElementLength(nestedSequences(100_000))).toBeUndefined()
	})

	it("refuses lengths that overrun and malformed headers", () => {
		expect(derElementLength(Uint8Array.of(0x30, 0x05, 0x02, 0x01))).toBeUndefined()
		expect(derElementLength(Uint8Array.of(0x30, 0x03, 0x02, 0x05, 0x00))).toBeUndefined()
		expect(derElementLength(Uint8Array.of(0x30, 0x85, 1, 0, 0, 0, 0))).toBeUndefined()
		// Indefinite length on a primitive.
		expect(derElementLength(Uint8Array.of(0x04, 0x80, 0x00, 0x00))).toBeUndefined()
		expect(derElementLength(new Uint8Array(0))).toBeUndefined()
	})

	it("measures the first element and ignores what follows", () => {
		expect(derElementLength(Uint8Array.of(0x30, 0x03, 0x02, 0x01, 0x05, 0xff, 0xff))).toBe(5)
		// Indefinite length closed by end-of-contents.
		expect(derElementLength(Uint8Array.of(0x30, 0x80, 0x02, 0x01, 0x05, 0x00, 0x00, 0xaa))).toBe(7)
		expect(derElementLength(Uint8Array.of(0x30, 0x80, 0x02, 0x01, 0x05))).toBeUndefined()
	})

	it("counts nesting encapsulated in OCTET and BIT STRINGs, and skips opaque content", () => {
		const deep = nestedSequences(64)
		const octets = (content: Uint8Array): Uint8Array =>
			Uint8Array.of(0x04, 0x82, content.length >> 8, content.length & 0xff, ...content)

		// The encapsulated SEQUENCEs sit one level below the string.
		expect(derElementLength(octets(nestedSequences(63)))).toBeDefined()
		expect(derElementLength(octets(deep))).toBeUndefined()
		expect(derElementLength(Uint8Array.of(0x03, 0x82, (deep.length + 1) >> 8, (deep.length + 1) & 0xff, 0, ...deep))).toBeUndefined()
		// Content that is no DER is data.
		expect(derElementLength(Uint8Array.of(0x30, 0x06, 0x04, 0x04, 0x30, 0x7f, 0x01, 0x02))).toBe(8)
	})

	it("reads headers inside opaque content as leniently as asn1js, so their nesting still counts", () => {
		const within = (content: Uint8Array): Uint8Array => {
			const octets = Uint8Array.of(0x04, 0x82, content.length >> 8, content.length & 0xff, ...content)

			return Uint8Array.of(0x30, 0x82, octets.length >> 8, octets.length & 0xff, ...octets)
		}
		const deep = nestedSequences(90)
		// A 5-byte long-form length with leading zeros: refused in structure, accepted by asn1js.
		const longLength = Uint8Array.of(0x30, 0x85, 0, 0, 0, deep.length >> 8, deep.length & 0xff, ...deep)
		// A tag with 5 continuation bytes.
		const longTag = Uint8Array.of(0xbf, 0x81, 0x81, 0x81, 0x81, 0x01, 0x82, deep.length >> 8, deep.length & 0xff, ...deep)

		expect(derElementLength(longLength)).toBeUndefined()
		expect(derElementLength(within(longLength))).toBeUndefined()
		expect(derElementLength(within(longTag))).toBeUndefined()

		// The same headers around shallow content are still data.
		const shallow = nestedSequences(3)
		const shallowLength = within(Uint8Array.of(0x30, 0x85, 0, 0, 0, 0, shallow.length, ...shallow))

		expect(derElementLength(shallowLength)).toBe(shallowLength.length)
		// Over asn1js's 8 length bytes is malformed even there: that string's scan ends.
		const overLength = within(Uint8Array.of(0x30, 0x89, 0, 0, 0, 0, 0, 0, 0, deep.length >> 8, deep.length & 0xff, ...deep))

		expect(derElementLength(overLength)).toBe(overLength.length)
	})

	it("counts the nesting of an element inside opaque content that runs past its parent's end", () => {
		const within = (content: Uint8Array): Uint8Array => {
			const octets = Uint8Array.of(0x04, 0x82, content.length >> 8, content.length & 0xff, ...content)

			return Uint8Array.of(0x30, 0x82, octets.length >> 8, octets.length & 0xff, ...octets)
		}
		// asn1js parses string content in BER mode, so it descends into a child longer than its parent.
		const overrun = within(Uint8Array.of(0x30, 0x03, ...nestedSequences(90)))

		expect(derElementLength(overrun)).toBeUndefined()

		// Shallow overrunning content is still data: the inner SEQUENCE ends its parent with it.
		const shallow = within(Uint8Array.of(0x30, 0x02, 0x30, 0x03, 0x02, 0x01, 0x05))

		expect(derElementLength(shallow)).toBe(shallow.length)
	})
})

// --- Corpus ---

const SIGNED = "xlsm/govuk__Self_cert_-_FT4_AHSC_and_training_of_governors_1617.xlsm"

describe.skipIf(!existsSync(join(CORPUS_DIR, SIGNED)))("the signed corpus file", () => {
	it("matches its legacy project digest and cannot check its MD5 signer", async () => {
		const location = await locateMacroProject(bytesSource(new Uint8Array(readFileSync(join(CORPUS_DIR, SIGNED)))))

		if (location.kind !== "located") {
			throw new Error("not located")
		}

		const result = await readOvbaProject(location.source)

		if (!result.ok) {
			throw new Error(result.reason)
		}

		const signature = await verifyMacroSignatures(location.source, result.project, macroCryptoDeps, { now: NOW })

		// The project digest matches (a mismatch would be invalid); WebCrypto has no MD5 signature check.
		expect(signature.state).toBe("unverifiable")
		expect(signature.signatures[0]?.subjectName).toBeTypeOf("string")
		expect(signatureBanner(signature)).toEqual({ state: "unverifiable", signed: true })
	})
})
