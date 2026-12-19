import type * as Asn1js from "asn1js"
import type * as Pkijs from "pkijs"
import type { Certificate, SignerInfo } from "pkijs"
import { md5 } from "../../crypto/legacy"
import {
	CURVE_BY_OID,
	DIGEST_ALGORITHMS,
	EC_PUBLIC_KEY_OID,
	RSA_ENCRYPTION_OID,
	ownedBytes,
	rsaModulusBits
} from "../../pdfsign/algorithms"
import { OID, type ParsedCms, type PdfAlgorithm, type PdfCryptoDeps } from "../../pdfsign/cms"
import { webCryptoSpki } from "../../pdfsign/keyInfo"
import { equalBytes } from "../../pdfsign/source"
import type { PdfDigestName } from "../../pdfsign/types"
import { MACRO_SIGNATURE_LIMITS } from "../limits"

// The encapsulated-content CMS check of a VBA project signature, built on
// core/pdfsign's parseCms and the same WebCrypto deps. It differs from pdfsign's detached check in what a VBA
// signature needs and in what it allows:
//
// - the signed content is embedded (an Authenticode SpcIndirectDataContent), and the messageDigest attribute is the
//   hash of that content's DER value without its tag and length, as Authenticode defines it;
// - SHA-1 is allowed (Office signs legacy and agile signatures with it), and reported as weak so the caller never
//   calls such a signature valid; MD5 is recognised but WebCrypto cannot verify an MD5 signature, so it is
//   unverifiable;
// - the signer key must be RSA (PKCS#1 v1.5) of 2048-8192 bits or EC P-256/P-384/P-521; anything else is
//   unverifiable before any key is imported, which also bounds the cost of a verification.
//
// Nothing here establishes trust: there is no trust store, and the certificate checks (validity now, the
// code-signing extended key usage) only decide between "verifies" and "certificate problem".

export type MacroDigestName = "MD5" | "SHA-1" | PdfDigestName

// The DER classes the check reads parsed structures with. The host passes the same asn1js and pkijs that core/pdfsign
// parses with (instanceof must hold), so neither library is a value import of this module.
export interface MacroDer {
	readonly asn1js: Pick<typeof Asn1js, "fromBER" | "Integer" | "ObjectIdentifier" | "OctetString" | "Sequence">
	readonly pkijs: Pick<typeof Pkijs, "ExtKeyUsage" | "RSAPublicKey">
}

export interface MacroCryptoDeps extends PdfCryptoDeps {
	// SHA-1 of `parts` concatenated (the platform's WebCrypto in the inspection worker).
	sha1(parts: readonly Uint8Array[]): Promise<Uint8Array>
	readonly der: MacroDer
}

export const SPC_INDIRECT_DATA_OID = "1.3.6.1.4.1.311.2.1.4"
export const CODE_SIGNING_EKU_OID = "1.3.6.1.5.5.7.3.3"

const EXT_KEY_USAGE_OID = "2.5.29.37"
const MD5_OID = "1.2.840.113549.2.5"
const SHA1_OID = "1.3.14.3.2.26"

const DIGEST_BY_OID: ReadonlyMap<string, MacroDigestName> = new Map<string, MacroDigestName>([
	[MD5_OID, "MD5"],
	[SHA1_OID, "SHA-1"],
	...Object.values(DIGEST_ALGORITHMS).map(digest => [digest.oid, digest.name] as const)
])

// Signature algorithms by OID and the digest each implies; null: the key's own identifier, the digest stated apart.
const RSA_SIGNATURES: ReadonlyMap<string, MacroDigestName | null> = new Map<string, MacroDigestName | null>([
	[RSA_ENCRYPTION_OID, null],
	["1.2.840.113549.1.1.4", "MD5"],
	["1.2.840.113549.1.1.5", "SHA-1"],
	...Object.values(DIGEST_ALGORITHMS).map(digest => [digest.rsaOid, digest.name] as const)
])

const ECDSA_SIGNATURES: ReadonlyMap<string, MacroDigestName | null> = new Map<string, MacroDigestName | null>([
	[EC_PUBLIC_KEY_OID, null],
	["1.2.840.10045.4.1", "SHA-1"],
	...Object.values(DIGEST_ALGORITHMS).map(digest => [digest.ecdsaOid, digest.name] as const)
])

export function digestName(oid: string): MacroDigestName | undefined {
	return DIGEST_BY_OID.get(oid)
}

// MD5 and SHA-1 are never strong enough to call a signature valid.
export function isWeakDigest(name: MacroDigestName): boolean {
	return name === "MD5" || name === "SHA-1"
}

// The digest of `parts` concatenated, without concatenating them where the algorithm streams.
export async function digestParts(name: MacroDigestName, parts: readonly Uint8Array[], deps: MacroCryptoDeps): Promise<Uint8Array> {
	if (name === "MD5") {
		return md5(...parts)
	}

	if (name === "SHA-1") {
		return deps.sha1(parts)
	}

	const digest = await deps.createDigest(
		name,
		parts.reduce((total, part) => total + part.length, 0)
	)

	for (const part of parts) {
		digest.update(part)
	}

	return digest.digest()
}

export type MacroCmsFailure = { readonly ok: false; readonly state: "invalid" | "unverifiable" }

export interface MacroCmsVerified {
	readonly ok: true
	// The signer's digest algorithm (of the messageDigest attribute and the signature).
	readonly digest: MacroDigestName
	// "RSA 2048", "ECDSA P-256".
	readonly algorithm: string
}

const INVALID: MacroCmsFailure = Object.freeze({ ok: false, state: "invalid" })
const UNVERIFIABLE: MacroCmsFailure = Object.freeze({ ok: false, state: "unverifiable" })

// The one value of the one attribute of `type`; a duplicate is a second reading of the same signature.
function signedAttribute(signer: SignerInfo, type: string): unknown {
	const found = signer.signedAttrs?.attributes.filter(item => item.type === type) ?? []

	if (found.length !== 1 || found[0]?.values.length !== 1) {
		return undefined
	}

	return found[0].values[0]
}

// A primitive OCTET STRING's bytes; a constructed one (BER) is refused: Office writes DER.
function primitiveOctets(value: unknown, { asn1js }: MacroDer): Uint8Array | undefined {
	if (!(value instanceof asn1js.OctetString) || value.valueBlock.isConstructed) {
		return undefined
	}

	return value.valueBlock.valueHexView
}

interface ResolvedKey {
	readonly importParams: PdfAlgorithm
	readonly verifyParams: PdfAlgorithm
	readonly label: string
	// ECDSA: bytes of r and of s in WebCrypto's raw form.
	readonly ecSize: number | undefined
}

function rsaBits(certificate: Certificate, { pkijs }: MacroDer): number | undefined {
	try {
		return rsaModulusBits(
			pkijs.RSAPublicKey.fromBER(ownedBytes(certificate.subjectPublicKeyInfo.subjectPublicKey.valueBlock.valueHexView)).modulus
				.valueBlock.valueHexView
		)
	} catch {
		return undefined
	}
}

// The WebCrypto parameters for the signer's key and signature algorithm, within the key caps.
function resolveKey(signer: SignerInfo, certificate: Certificate, digest: MacroDigestName, der: MacroDer): ResolvedKey | MacroCmsFailure {
	const signatureId = signer.signatureAlgorithm.algorithmId
	const keyInfo = certificate.subjectPublicKeyInfo
	const keyId = keyInfo.algorithm.algorithmId

	if (keyId === RSA_ENCRYPTION_OID) {
		const implied = RSA_SIGNATURES.get(signatureId)
		const bits = rsaBits(certificate, der)

		if (bits === undefined) {
			return INVALID
		}

		if (bits < MACRO_SIGNATURE_LIMITS.rsaMinBits || bits > MACRO_SIGNATURE_LIMITS.rsaMaxBits) {
			return UNVERIFIABLE
		}

		// WebCrypto has no MD5; a signature algorithm whose digest differs from the signer's is not checked.
		if (implied === undefined || (implied !== null && implied !== digest) || digest === "MD5") {
			return UNVERIFIABLE
		}

		return {
			importParams: { name: "RSASSA-PKCS1-v1_5", hash: digest },
			verifyParams: { name: "RSASSA-PKCS1-v1_5" },
			label: `RSA ${bits}`,
			ecSize: undefined
		}
	}

	if (keyId === EC_PUBLIC_KEY_OID) {
		const curveParam: unknown = keyInfo.algorithm.algorithmParams
		const curve = curveParam instanceof der.asn1js.ObjectIdentifier ? CURVE_BY_OID.get(curveParam.valueBlock.toString()) : undefined
		const implied = ECDSA_SIGNATURES.get(signatureId)

		if (curve === undefined || implied === undefined || (implied !== null && implied !== digest) || digest === "MD5") {
			return UNVERIFIABLE
		}

		return {
			importParams: { name: "ECDSA", namedCurve: curve.name },
			verifyParams: { name: "ECDSA", hash: digest },
			label: `ECDSA ${curve.name}`,
			ecSize: curve.size
		}
	}

	return UNVERIFIABLE
}

// ECDSA-Sig-Value (a DER SEQUENCE of r and s) as WebCrypto's fixed-size r || s.
function ecdsaRaw(value: Uint8Array, size: number, { asn1js }: MacroDer): Uint8Array<ArrayBuffer> | undefined {
	const parsed = asn1js.fromBER(ownedBytes(value))

	if (parsed.offset !== value.length || !(parsed.result instanceof asn1js.Sequence)) {
		return undefined
	}

	const [r, s, extra] = parsed.result.valueBlock.value

	if (!(r instanceof asn1js.Integer) || !(s instanceof asn1js.Integer) || extra !== undefined) {
		return undefined
	}

	const out = new Uint8Array(size * 2)

	for (const [i, part] of [r, s].entries()) {
		let value = part.valueBlock.valueHexView
		let at = 0

		while (at < value.length - 1 && value[at] === 0) {
			at++
		}

		value = value.subarray(at)

		if (value.length > size) {
			return undefined
		}

		out.set(value, size * (i + 1) - value.length)
	}

	return out
}

// Checks the signer of `cms` over `content`, the DER value (tag and length removed) of its embedded content: the
// content-type and messageDigest signed attributes, then the signature over the signed attributes with the signer
// certificate's key.
export async function verifyEncapsulatedCms(
	cms: ParsedCms,
	content: Uint8Array,
	deps: MacroCryptoDeps
): Promise<MacroCmsVerified | MacroCmsFailure> {
	const { signer } = cms
	const digest = digestName(signer.digestAlgorithm.algorithmId)

	if (digest === undefined) {
		return UNVERIFIABLE
	}

	// Without signed attributes the signature would be over the content itself; Authenticode always has them.
	if (signer.signedAttrs === undefined) {
		return UNVERIFIABLE
	}

	const contentType = signedAttribute(signer, OID.contentType)

	if (!(contentType instanceof deps.der.asn1js.ObjectIdentifier) || contentType.valueBlock.toString() !== cms.contentType) {
		return INVALID
	}

	const messageDigest = primitiveOctets(signedAttribute(signer, OID.messageDigest), deps.der)

	if (messageDigest === undefined || !equalBytes(messageDigest, await digestParts(digest, [content], deps))) {
		return INVALID
	}

	const certificate = cms.signerCertificate

	if (certificate === null) {
		return INVALID
	}

	const resolved = resolveKey(signer, certificate, digest, deps.der)

	if ("ok" in resolved) {
		return resolved
	}

	// The DER of the SET OF attributes: the [0] IMPLICIT tag replaced by SET, as signed.
	const signedAttrs = new Uint8Array(signer.signedAttrs.encodedValue)

	if (signedAttrs.length === 0) {
		return INVALID
	}

	signedAttrs[0] = 0x31

	let signature: Uint8Array<ArrayBuffer> | undefined = ownedBytes(signer.signature.valueBlock.valueHexView)

	if (resolved.ecSize !== undefined) {
		signature = ecdsaRaw(signature, resolved.ecSize, deps.der)

		if (signature === undefined) {
			return INVALID
		}
	}

	let key: unknown

	try {
		key = await deps.subtle.importKey("spki", ownedBytes(webCryptoSpki(certificate)), resolved.importParams, false, ["verify"])
	} catch {
		return UNVERIFIABLE
	}

	let valid: boolean

	try {
		valid = await deps.subtle.verify(resolved.verifyParams, key, signature, signedAttrs)
	} catch {
		return UNVERIFIABLE
	}

	return valid ? { ok: true, digest, algorithm: resolved.label } : INVALID
}

// Whether the certificate is within its validity period at `now` and its extended key usage includes code
// signing. A certificate without the extension fails: Office signs macros only with code-signing certificates.
export function certificateUsable(certificate: Certificate, now: number, { pkijs }: MacroDer): boolean {
	const notBefore = certificate.notBefore.value.getTime()
	const notAfter = certificate.notAfter.value.getTime()

	if (!(now >= notBefore && now <= notAfter)) {
		return false
	}

	const extension = certificate.extensions?.find(item => item.extnID === EXT_KEY_USAGE_OID)
	const usage: unknown = extension?.parsedValue

	return usage instanceof pkijs.ExtKeyUsage && usage.keyPurposes.includes(CODE_SIGNING_EKU_OID)
}
