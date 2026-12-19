// A test-only builder of VBA project signature blobs ([MS-OSHARED] §2.3.2): self-made certificates and a PKCS#7
// SignedData over an Authenticode SpcIndirectDataContent, wrapped in DigSigInfoSerialized. Every part can be bent
// (digests, certificates, keys, the wrapper), so hostile blobs are built from the same pieces as good ones. Keys come
// from Node's WebCrypto; certificate self-signatures are placeholders, since no chain is ever checked. Never shipped.

import { sign as nodeSign, webcrypto } from "node:crypto"
import * as asn1js from "asn1js"
import {
	AlgorithmIdentifier,
	Attribute,
	AttributeTypeAndValue,
	Certificate,
	ContentInfo,
	EncapsulatedContentInfo,
	ExtKeyUsage,
	Extension,
	IssuerAndSerialNumber,
	PublicKeyInfo,
	RSAPublicKey,
	SignedAndUnsignedAttributes,
	SignedData,
	SignerInfo
} from "pkijs"
import {
	CODE_SIGNING_EKU_OID,
	SPC_INDIRECT_DATA_OID,
	digestParts,
	type MacroCryptoDeps,
	type MacroDigestName
} from "../../../core/macros/ovba/cmsVerify"
import { createPdfDigest } from "../../../dom/pdfedit/digest"
import { concat, u32 } from "./project"

const subtle = webcrypto.subtle

export const macroCryptoDeps: MacroCryptoDeps = {
	subtle,
	createDigest: createPdfDigest,
	sha1: async parts => new Uint8Array(await subtle.digest("SHA-1", concat(...parts))),
	der: { asn1js, pkijs: { ExtKeyUsage, RSAPublicKey } }
}

const DIGEST_OIDS: Readonly<Record<MacroDigestName, string>> = {
	MD5: "1.2.840.113549.2.5",
	"SHA-1": "1.3.14.3.2.26",
	"SHA-256": "2.16.840.1.101.3.4.2.1",
	"SHA-384": "2.16.840.1.101.3.4.2.2",
	"SHA-512": "2.16.840.1.101.3.4.2.3"
}

const RSA_ENCRYPTION = "1.2.840.113549.1.1.1"
const EC_PUBLIC_KEY = "1.2.840.10045.2.1"
const SHA256_WITH_RSA = "1.2.840.113549.1.1.11"
const CONTENT_TYPE = "1.2.840.113549.1.9.3"
const MESSAGE_DIGEST = "1.2.840.113549.1.9.4"
const SIGNED_DATA = "1.2.840.113549.1.7.2"
const SPC_SIPINFO = "1.3.6.1.4.1.311.2.1.30"

export interface FixtureKey {
	readonly kind: "rsa" | "ec"
	readonly pkcs8: Uint8Array<ArrayBuffer>
	readonly spki: Uint8Array<ArrayBuffer>
}

export async function rsaKey(): Promise<FixtureKey> {
	const pair = await subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
		true,
		["sign", "verify"]
	)

	return {
		kind: "rsa",
		pkcs8: new Uint8Array(await subtle.exportKey("pkcs8", pair.privateKey)),
		spki: new Uint8Array(await subtle.exportKey("spki", pair.publicKey))
	}
}

export async function ecKey(): Promise<FixtureKey> {
	const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])

	return {
		kind: "ec",
		pkcs8: new Uint8Array(await subtle.exportKey("pkcs8", pair.privateKey)),
		spki: new Uint8Array(await subtle.exportKey("spki", pair.publicKey))
	}
}

// An RSA public key of `bits` bits that no one holds the private half of (a cap test never verifies with it).
export function fakeRsaSpki(bits: number): Uint8Array<ArrayBuffer> {
	const modulus = new Uint8Array(bits / 8 + 1)

	modulus.fill(0xab)
	modulus[0] = 0
	modulus[1] = 0x80
	modulus[modulus.length - 1] = 0x01

	const key = new RSAPublicKey({
		modulus: new asn1js.Integer({ valueHex: modulus }),
		publicExponent: new asn1js.Integer({ value: 65537 })
	})
	const info = new PublicKeyInfo({
		algorithm: new AlgorithmIdentifier({ algorithmId: RSA_ENCRYPTION, algorithmParams: new asn1js.Null() }),
		subjectPublicKey: new asn1js.BitString({ valueHex: key.toSchema().toBER(false) })
	})

	return new Uint8Array(info.toSchema().toBER(false))
}

export interface FixtureCertificate {
	readonly spki: Uint8Array<ArrayBuffer>
	readonly commonName?: string
	readonly notBefore?: Date
	readonly notAfter?: Date
	// Extended key usages; null leaves the extension out.
	readonly keyUsages?: readonly string[] | null
	readonly serial?: number
}

function name(commonName: string): AttributeTypeAndValue[] {
	return [new AttributeTypeAndValue({ type: "2.5.4.3", value: new asn1js.Utf8String({ value: commonName }) })]
}

export function certificate(options: FixtureCertificate): Certificate {
	const cert = new Certificate()
	const sigAlg = new AlgorithmIdentifier({ algorithmId: SHA256_WITH_RSA, algorithmParams: new asn1js.Null() })

	cert.version = 2
	cert.serialNumber = new asn1js.Integer({ value: options.serial ?? 1 })
	cert.subject.typesAndValues = name(options.commonName ?? "Fixture Signer")
	cert.issuer.typesAndValues = name("Fixture CA")
	cert.notBefore.value = options.notBefore ?? new Date(Date.UTC(2025, 0, 1))
	cert.notAfter.value = options.notAfter ?? new Date(Date.UTC(2030, 0, 1))
	cert.subjectPublicKeyInfo = PublicKeyInfo.fromBER(options.spki)
	cert.signature = sigAlg
	cert.signatureAlgorithm = sigAlg

	const usages = options.keyUsages === undefined ? [CODE_SIGNING_EKU_OID] : options.keyUsages

	if (usages !== null) {
		cert.extensions = [
			new Extension({
				extnID: "2.5.29.37",
				extnValue: new ExtKeyUsage({ keyPurposes: [...usages] }).toSchema().toBER(false),
				parsedValue: new ExtKeyUsage({ keyPurposes: [...usages] })
			})
		]
	}

	cert.tbsView = new Uint8Array(cert.encodeTBS().toBER(false))
	cert.signatureValue = new asn1js.BitString({ valueHex: new Uint8Array(256) })

	return cert
}

// [MS-OSHARED] SigDataV1Serialized around a source hash.
export function sigDataV1(digest: MacroDigestName, sourceHash: Uint8Array, algorithmOid = DIGEST_OIDS[digest]): Uint8Array {
	const algorithm = Uint8Array.from(`${algorithmOid}\0`, char => char.charCodeAt(0))

	return concat(
		u32(algorithm.length),
		u32(0),
		u32(sourceHash.length),
		u32(24),
		u32(24 + algorithm.length),
		u32(24 + algorithm.length),
		algorithm,
		sourceHash
	)
}

export interface FixtureSignature {
	readonly format: "legacy" | "agile" | "v3"
	// The normalized data the signer hashes (in order).
	readonly signed: readonly Uint8Array[]
	readonly key: FixtureKey
	readonly certificate: Certificate
	// Extra certificates carried in the SignedData.
	readonly extraCertificates?: readonly Certificate[]
	// The DigestInfo algorithm (agile, V3); legacy always hashes with MD5 and names this one.
	readonly contentDigest?: MacroDigestName
	// The signer's digest (messageDigest and signature).
	readonly signerDigest?: MacroDigestName
	// Agile and V3: wrap the hash in SigDataV1Serialized (the default) or carry it bare.
	readonly sigData?: boolean
	// Flip one byte of the RSA/ECDSA signature value.
	readonly breakSignature?: boolean
	// The DigSigBlob form (8-byte header) rather than the OOXML part's DigSigInfoSerialized alone.
	readonly blobHeader?: boolean
}

function algorithm(oid: string): AlgorithmIdentifier {
	return new AlgorithmIdentifier({ algorithmId: oid, algorithmParams: new asn1js.Null() })
}

// The signature as WebCrypto (or, for MD5, Node) makes it; ECDSA's raw r || s becomes the DER ECDSA-Sig-Value CMS carries.
async function sign(key: FixtureKey, digest: MacroDigestName, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
	// WebCrypto has no MD5; Node's OpenSSL signs with it.
	if (key.kind === "rsa" && digest === "MD5") {
		return new Uint8Array(nodeSign("md5", data, { key: Buffer.from(key.pkcs8), format: "der", type: "pkcs8" }))
	}

	if (key.kind === "rsa") {
		const imported = await subtle.importKey("pkcs8", key.pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: digest }, false, ["sign"])

		return new Uint8Array(await subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, imported, data))
	}

	const imported = await subtle.importKey("pkcs8", key.pkcs8, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"])
	const raw = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: digest }, imported, data))
	const integer = (bytes: Uint8Array): asn1js.Integer =>
		new asn1js.Integer({ valueHex: (bytes[0] ?? 0) & 0x80 ? concat(Uint8Array.of(0), bytes) : bytes })

	return new Uint8Array(new asn1js.Sequence({ value: [integer(raw.subarray(0, 32)), integer(raw.subarray(32))] }).toBER(false))
}

// The PKCS#7 SignedData (DER) of a VBA signature.
export async function signatureDer(options: FixtureSignature): Promise<Uint8Array> {
	const contentDigest = options.format === "legacy" ? "MD5" : (options.contentDigest ?? "SHA-256")
	const named = options.format === "legacy" ? (options.contentDigest ?? "MD5") : contentDigest
	const signerDigest = options.signerDigest ?? "SHA-256"
	const hash = await digestParts(contentDigest, options.signed, macroCryptoDeps)
	const digest = options.format !== "legacy" && options.sigData !== false ? sigDataV1(contentDigest, hash) : hash
	const indirect = new asn1js.Sequence({
		value: [
			new asn1js.Sequence({
				value: [new asn1js.ObjectIdentifier({ value: SPC_SIPINFO }), new asn1js.OctetString({ valueHex: new Uint8Array(16) })]
			}),
			new asn1js.Sequence({ value: [algorithm(DIGEST_OIDS[named]).toSchema(), new asn1js.OctetString({ valueHex: digest })] })
		]
	})
	const indirectDer = new Uint8Array(indirect.toBER(false))
	// Authenticode: the messageDigest covers the content's value, without its tag and length.
	const header = indirectDer[1]! < 0x80 ? 2 : 2 + (indirectDer[1]! & 0x7f)
	const messageDigest = await digestParts(signerDigest, [indirectDer.subarray(header)], macroCryptoDeps)
	const signedAttrs = new SignedAndUnsignedAttributes({
		type: 0,
		attributes: [
			new Attribute({ type: CONTENT_TYPE, values: [new asn1js.ObjectIdentifier({ value: SPC_INDIRECT_DATA_OID })] }),
			new Attribute({ type: MESSAGE_DIGEST, values: [new asn1js.OctetString({ valueHex: messageDigest })] })
		]
	})
	const toSign = new Uint8Array(signedAttrs.toSchema().toBER(false))

	toSign[0] = 0x31

	const signature = await sign(options.key, signerDigest, toSign)

	if (options.breakSignature === true) {
		signature[signature.length - 8]! ^= 0x01
	}

	const signer = new SignerInfo({
		version: 1,
		sid: new IssuerAndSerialNumber({ issuer: options.certificate.issuer, serialNumber: options.certificate.serialNumber }),
		digestAlgorithm: algorithm(DIGEST_OIDS[signerDigest]),
		signedAttrs,
		signatureAlgorithm:
			options.key.kind === "rsa" ? algorithm(RSA_ENCRYPTION) : new AlgorithmIdentifier({ algorithmId: EC_PUBLIC_KEY }),
		signature: new asn1js.OctetString({ valueHex: signature })
	})
	const signedData = new SignedData({
		version: 1,
		digestAlgorithms: [algorithm(DIGEST_OIDS[signerDigest])],
		// From its schema: the typed constructor takes only an OCTET STRING, and Authenticode embeds a SEQUENCE.
		encapContentInfo: new EncapsulatedContentInfo({
			schema: new asn1js.Sequence({
				value: [
					new asn1js.ObjectIdentifier({ value: SPC_INDIRECT_DATA_OID }),
					new asn1js.Constructed({ idBlock: { tagClass: 3, tagNumber: 0 }, value: [indirect] })
				]
			})
		}),
		certificates: [options.certificate, ...(options.extraCertificates ?? [])],
		signerInfos: [signer]
	})

	return new Uint8Array(new ContentInfo({ contentType: SIGNED_DATA, content: signedData.toSchema(true) }).toSchema().toBER(false))
}

// DigSigInfoSerialized (or a DigSigBlob) around PKCS#7 bytes; offsets count from the DigSigBlob's start.
export function wrapSignature(der: Uint8Array, blobHeader = false): Uint8Array {
	const info = concat(
		u32(der.length),
		u32(44),
		u32(0),
		u32(44 + der.length),
		u32(0),
		u32(44 + der.length),
		u32(0),
		u32(0),
		u32(44 + der.length)
	)

	return blobHeader ? concat(u32(info.length + der.length), u32(8), info, der) : concat(info, der)
}

export async function signatureBlob(options: FixtureSignature): Promise<Uint8Array> {
	return wrapSignature(await signatureDer(options), options.blobHeader === true)
}

// `depth` SEQUENCEs nested inside each other, the innermost empty.
export function nestedSequences(depth: number): Uint8Array {
	let inner: Uint8Array = new Uint8Array(0)

	for (let i = 0; i < depth; i++) {
		const length = inner.length
		const header =
			length < 0x80
				? Uint8Array.of(0x30, length)
				: length < 0x100
					? Uint8Array.of(0x30, 0x81, length)
					: Uint8Array.of(0x30, 0x82, length >> 8, length & 0xff)

		inner = concat(header, inner)
	}

	return inner
}
