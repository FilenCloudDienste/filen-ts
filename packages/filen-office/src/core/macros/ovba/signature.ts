import type { Certificate } from "pkijs"
import { certificateInfo } from "../../pdfsign/certificate"
import { parseCms, type ParsedCms } from "../../pdfsign/cms"
import { equalBytes } from "../../pdfsign/source"
import { sanitizeDisplay } from "../display"
import { MACRO_SIGNATURE_LIMITS } from "../limits"
import type {
	MacroSignature,
	MacroSignatureBlob,
	MacroSignatureDetails,
	MacroSignatureFormat,
	MacroSignatureState,
	MacroSource
} from "../types"
import { OvbaError } from "./decompress"
import {
	SPC_INDIRECT_DATA_OID,
	certificateUsable,
	digestName,
	digestParts,
	isWeakDigest,
	verifyEncapsulatedCms,
	type MacroCryptoDeps,
	type MacroDer,
	type MacroDigestName
} from "./cmsVerify"
import { derElementLength, readDerHeader } from "./derBounds"
import type { OvbaProject } from "./modules"
import {
	contentNormalizedData,
	formsNormalizedData,
	projectNormalizedData,
	readNormalizationInput,
	v3ContentNormalizedData,
	type OvbaNormalizationInput,
	type OvbaNormalized
} from "./normalize"

// VBA project signature verification, run in the inspection worker, never in the
// sandbox, from the raw signature blobs the locator found:
//
// 1. Read the [MS-OSHARED] DigSigInfoSerialized wrapper (with or without the 8-byte DigSigBlob header) around the
//    PKCS#7 SignedData. A blob over MACRO_SIGNATURE_LIMITS.blobBytes, or with more certificates than
//    certificatesPerBlob, is malformed: invalid.
// 2. Bound the DER (derBounds.ts) before asn1js and pkijs parse it.
// 3. Parse with pdfsign's parseCms; the content is an Authenticode SpcIndirectDataContent whose DigestInfo holds the
//    project digest (legacy) or a SigDataV1Serialized around it (agile, V3).
// 4. Compute the project digest from the normalized data ([MS-OVBA] §2.4.2): legacy hashes Content Normalized Data
//    with MD5 whatever the DigestInfo names; agile hashes Content plus Forms Normalized Data, and V3 hashes V3 Content
//    plus Project Normalized Data, both with the algorithm the DigestInfo names.
// 5. Check the signer (cmsVerify.ts), then the certificate's validity now and its code-signing usage.
//
// Only a V3 signature with strong digests over normalized data read with certainty can be valid. Legacy and agile
// signatures leave Attribute lines and the PROJECT stream uncovered, so they are weak at best. A signature never
// grants consent and names no trusted publisher: the certificate's names are unverified, and only the details carry
// them (sanitized); the banner model is the state alone.

const STATE_RANK: Readonly<Record<MacroSignatureState, number>> = {
	unsigned: 0,
	notVerified: 1,
	unverifiable: 2,
	certificateProblem: 3,
	weak: 4,
	valid: 5,
	// Wins over everything; ranked apart.
	invalid: -1
}

// The banner state of several signatures: any invalid one wins, otherwise the strongest; none is unsigned.
export function combineSignatureStates(states: readonly MacroSignatureState[]): MacroSignatureState {
	let best: MacroSignatureState = "unsigned"

	for (const state of states) {
		if (state === "invalid") {
			return "invalid"
		}

		if (STATE_RANK[state] > STATE_RANK[best]) {
			best = state
		}
	}

	return best
}

// What the banner shows: the state, and whether the file carries any signature. Never a certificate name: a
// self-made certificate can carry any name.
export interface MacroSignatureBanner {
	readonly state: MacroSignatureState
	readonly signed: boolean
}

export function signatureBanner(signature: MacroSignature): MacroSignatureBanner {
	return { state: signature.state, signed: signature.state !== "unsigned" }
}

// --- The blob ---

// DigSigInfoSerialized: nine u32 fields, the first two cbSignature and signatureOffset.
const INFO_BYTES = 36
const BLOB_HEADER_BYTES = 8
const SEQUENCE = 0x30

function u32(bytes: Uint8Array, at: number): number {
	return ((bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8) | ((bytes[at + 2] ?? 0) << 16) | ((bytes[at + 3] ?? 0) << 24)) >>> 0
}

// The PKCS#7 bytes of a signature blob. A compound-file stream holds a DigSigBlob (cb, serializedPointer = 8, then
// the DigSigInfoSerialized); an OOXML signature part holds the DigSigInfoSerialized alone. Its offsets count from the
// start of the DigSigBlob, so in a part they are 8 more than the position; an offset counted from the
// DigSigInfoSerialized itself is accepted too. The signature must start with a SEQUENCE inside the blob.
export function signatureBytes(blob: Uint8Array): Uint8Array | undefined {
	const infoStart = blob.length >= BLOB_HEADER_BYTES + INFO_BYTES && u32(blob, 4) === BLOB_HEADER_BYTES ? BLOB_HEADER_BYTES : 0

	if (blob.length < infoStart + INFO_BYTES) {
		return undefined
	}

	const size = u32(blob, infoStart)
	const offset = u32(blob, infoStart + 4)

	for (const base of [infoStart - BLOB_HEADER_BYTES, infoStart]) {
		const start = base + offset

		if (size > 0 && start >= infoStart + INFO_BYTES && start + size <= blob.length && blob[start] === SEQUENCE) {
			return blob.subarray(start, start + size)
		}
	}

	return undefined
}

interface IndirectData {
	// The DER value of the SpcIndirectDataContent without its tag and length: what messageDigest hashes.
	readonly content: Uint8Array
	readonly digestAlgorithm: string
	readonly digest: Uint8Array
}

// SpcIndirectDataContent(V2) ::= SEQUENCE { data SpcAttributeTypeAndOptionalValue, messageDigest DigestInfo }.
function indirectData(cms: ParsedCms, { asn1js }: MacroDer): IndirectData | undefined {
	const eContent: unknown = cms.signedData.encapContentInfo.eContent

	if (!(eContent instanceof asn1js.Sequence)) {
		return undefined
	}

	const raw = eContent.valueBeforeDecodeView
	const header = readDerHeader(raw, 0, raw.length)

	if (header?.length === undefined || header.headerLength + header.length !== raw.length) {
		return undefined
	}

	const [data, digestInfo, extra] = eContent.valueBlock.value

	if (!(data instanceof asn1js.Sequence) || !(digestInfo instanceof asn1js.Sequence) || extra !== undefined) {
		return undefined
	}

	const [algorithm, digest, more] = digestInfo.valueBlock.value

	if (
		!(algorithm instanceof asn1js.Sequence) ||
		!(digest instanceof asn1js.OctetString) ||
		digest.valueBlock.isConstructed ||
		more !== undefined
	) {
		return undefined
	}

	const oid = algorithm.valueBlock.value[0]

	if (!(oid instanceof asn1js.ObjectIdentifier)) {
		return undefined
	}

	return {
		content: raw.subarray(header.headerLength),
		digestAlgorithm: oid.valueBlock.toString(),
		digest: digest.valueBlock.valueHexView
	}
}

const DIGEST_BYTES: Readonly<Record<MacroDigestName, number>> = { MD5: 16, "SHA-1": 20, "SHA-256": 32, "SHA-384": 48, "SHA-512": 64 }

interface SigData {
	// The OID string, when the structure names one.
	readonly algorithm: string | undefined
	readonly sourceHash: Uint8Array
}

// [MS-OSHARED] SigDataV1Serialized: algorithmIdSize, compiledHashSize, sourceHashSize, then their offsets from the
// structure's start, then the null-terminated ANSI algorithm OID, the compiled hash (unused) and the source hash.
function sigData(bytes: Uint8Array): SigData | undefined {
	if (bytes.length < 24) {
		return undefined
	}

	const field = (size: number, offset: number): Uint8Array | undefined =>
		offset >= 24 && offset + size <= bytes.length ? bytes.subarray(offset, offset + size) : undefined
	const algorithmId = field(u32(bytes, 0), u32(bytes, 12))
	const sourceHash = field(u32(bytes, 8), u32(bytes, 20))

	if (algorithmId === undefined || sourceHash === undefined || field(u32(bytes, 4), u32(bytes, 16)) === undefined) {
		return undefined
	}

	let algorithm = ""

	for (const byte of algorithmId) {
		if (byte === 0) {
			break
		}

		// An OID is digits and dots; anything else is not one.
		if (!(byte === 0x2e || (byte >= 0x30 && byte <= 0x39))) {
			return undefined
		}

		algorithm += String.fromCharCode(byte)
	}

	return { algorithm: algorithm === "" ? undefined : algorithm, sourceHash }
}

// --- Normalized data, computed once per kind and only when a signature needs it ---

type Normalized =
	| { readonly ok: true; readonly parts: readonly Uint8Array[]; readonly uncertain: boolean }
	| { readonly ok: false; readonly state: "invalid" | "unverifiable" }

type NormalizedKind = "content" | "forms" | "v3Content" | "project"

const NORMALIZE: Readonly<Record<NormalizedKind, (input: OvbaNormalizationInput) => OvbaNormalized>> = {
	content: contentNormalizedData,
	forms: formsNormalizedData,
	v3Content: v3ContentNormalizedData,
	project: projectNormalizedData
}

// The normalized data each format hashes, in order.
const FORMAT_KINDS: Readonly<Record<"legacy" | "agile" | "v3", readonly NormalizedKind[]>> = {
	legacy: ["content"],
	agile: ["content", "forms"],
	v3: ["v3Content", "project"]
}

class Normalizer {
	readonly #source: MacroSource
	readonly #project: OvbaProject | undefined
	#input: Promise<OvbaNormalizationInput> | undefined
	// Per kind, so Content Normalized Data is built once for both legacy and agile signatures; a kind that failed
	// keeps its error.
	readonly #kinds = new Map<NormalizedKind, OvbaNormalized | OvbaError>()

	constructor(source: MacroSource, project: OvbaProject | undefined) {
		this.#source = source
		this.#project = project
	}

	async get(format: "legacy" | "agile" | "v3"): Promise<Normalized> {
		const project = this.#project

		// An unreadable project: what was signed cannot be rebuilt.
		if (project === undefined) {
			return { ok: false, state: "unverifiable" }
		}

		try {
			this.#input ??= readNormalizationInput(this.#source, project)

			const input = await this.#input
			const parts: OvbaNormalized[] = []

			for (const kind of FORMAT_KINDS[format]) {
				let part = this.#kinds.get(kind)

				if (part === undefined) {
					try {
						part = NORMALIZE[kind](input)
					} catch (error) {
						if (!(error instanceof OvbaError)) {
							throw error
						}

						part = error
					}

					this.#kinds.set(kind, part)
				}

				if (part instanceof OvbaError) {
					throw part
				}

				parts.push(part)
			}

			return { ok: true, parts: parts.map(part => part.data), uncertain: parts.some(part => part.uncertain) }
		} catch (error) {
			if (error instanceof OvbaError) {
				// Over a cap is a malformed signature input; anything else cannot be checked.
				return { ok: false, state: error.kind === "limit" ? "invalid" : "unverifiable" }
			}

			throw error
		}
	}
}

// --- One signature ---

interface Outcome {
	readonly state: MacroSignatureState
	readonly certificate?: Certificate | null
	readonly digest?: MacroDigestName
	readonly algorithm?: string
}

async function verifyBlob(blob: MacroSignatureBlob, normalizer: Normalizer, deps: MacroCryptoDeps, now: number): Promise<Outcome> {
	if (blob.format === "odf") {
		// XML-DSig is not verified in v1.
		return { state: "notVerified" }
	}

	// The locator keeps a blob over the cap as an empty one; both are malformed.
	if (blob.bytes.length === 0 || blob.bytes.length > MACRO_SIGNATURE_LIMITS.blobBytes) {
		return { state: "invalid" }
	}

	const wrapped = signatureBytes(blob.bytes)
	const length = wrapped === undefined ? undefined : derElementLength(wrapped)

	if (wrapped === undefined || length === undefined) {
		return { state: "invalid" }
	}

	const parsed = parseCms(wrapped.subarray(0, length))

	if (!parsed.ok) {
		return { state: parsed.state }
	}

	const cms = parsed.cms

	if ((cms.signedData.certificates?.length ?? 0) > MACRO_SIGNATURE_LIMITS.certificatesPerBlob) {
		return { state: "invalid" }
	}

	const certificate = cms.signerCertificate

	if (cms.contentType !== SPC_INDIRECT_DATA_OID) {
		return { state: "invalid", certificate }
	}

	const indirect = indirectData(cms, deps.der)

	if (indirect === undefined) {
		return { state: "invalid", certificate }
	}

	// Legacy: MD5 whatever the DigestInfo says (a quirk of the format).
	const digest = blob.format === "legacy" ? "MD5" : digestName(indirect.digestAlgorithm)

	if (digest === undefined) {
		return { state: "unverifiable", certificate }
	}

	let signed: Uint8Array | undefined = indirect.digest

	if (blob.format !== "legacy" && signed.length !== DIGEST_BYTES[digest]) {
		const data = sigData(signed)

		if (data === undefined || (data.algorithm !== undefined && digestName(data.algorithm) !== digest)) {
			return { state: "unverifiable", certificate, digest }
		}

		signed = data.sourceHash
	}

	const normalized = await normalizer.get(blob.format)

	if (!normalized.ok) {
		return { state: normalized.state, certificate, digest }
	}

	const actual = await digestParts(digest, normalized.parts, deps)

	if (!equalBytes(actual, signed)) {
		// The code changed after signing, unless the normalization is a reading no Office-signed sample confirmed.
		return { state: normalized.uncertain ? "unverifiable" : "invalid", certificate, digest }
	}

	const verified = await verifyEncapsulatedCms(cms, indirect.content, deps)

	if (!verified.ok) {
		return { state: verified.state, certificate, digest }
	}

	const outcome = { certificate, digest, algorithm: verified.algorithm }

	// verifyEncapsulatedCms has found the signer certificate.
	if (certificate === null || !certificateUsable(certificate, now, deps.der)) {
		return { state: "certificateProblem", ...outcome }
	}

	if (blob.format !== "v3" || normalized.uncertain || isWeakDigest(digest) || isWeakDigest(verified.digest)) {
		return { state: "weak", ...outcome }
	}

	return { state: "valid", ...outcome }
}

function details(format: MacroSignatureFormat, outcome: Outcome): MacroSignatureDetails {
	const certificate = outcome.certificate ?? undefined
	let subjectName: string | undefined
	let issuerName: string | undefined
	let notBefore: number | undefined
	let notAfter: number | undefined

	if (certificate !== undefined) {
		try {
			const info = certificateInfo(certificate)

			subjectName = sanitizeDisplay(info.commonName ?? info.subject, "certificateName")
			issuerName = sanitizeDisplay(info.issuer, "certificateName")
			notBefore = Number.isFinite(info.notBefore) ? info.notBefore : undefined
			notAfter = Number.isFinite(info.notAfter) ? info.notAfter : undefined
		} catch {
			// A certificate whose names cannot be read shows none.
		}
	}

	return {
		format,
		state: outcome.state,
		subjectName,
		issuerName,
		notBefore,
		notAfter,
		digestAlgorithm: outcome.digest,
		signatureAlgorithm: outcome.algorithm
	}
}

export interface VerifyMacroSignaturesOptions {
	// The time certificates are checked at, in milliseconds since the epoch; now when absent.
	readonly now?: number
}

// Verifies every signature of a located project. `project` is the project readOvbaProject read from `source`, or
// undefined when it is unreadable (its signatures then cannot be checked). Never throws on document data: anything
// malformed is invalid, anything this verifier cannot check is unverifiable.
export async function verifyMacroSignatures(
	source: MacroSource,
	project: OvbaProject | undefined,
	deps: MacroCryptoDeps,
	options: VerifyMacroSignaturesOptions = {}
): Promise<MacroSignature> {
	const now = options.now ?? Date.now()
	const normalizer = new Normalizer(source, project)
	const signatures: MacroSignatureDetails[] = []

	for (const blob of source.signatures) {
		let outcome: Outcome

		try {
			outcome = await verifyBlob(blob, normalizer, deps, now)
		} catch {
			// A parser or platform failure on hostile bytes: nothing was established.
			outcome = { state: "unverifiable" }
		}

		signatures.push(details(blob.format, outcome))
	}

	return { state: combineSignatureStates(signatures.map(signature => signature.state)), signatures }
}
