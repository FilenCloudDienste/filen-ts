import { ZipArchive, bytesSource, type ByteSource } from "../opc/index"
import { MANIFEST_PATH, parseManifest } from "./manifest"
import { OdfPackage, type OdfEncryption } from "./package"

// The encryption names of ODF 1.3 Part 2 §4.8–§4.12 that a password opens here (crypto.ts), plus LibreOffice's
// Argon2id key derivation.
export const BLOWFISH = "Blowfish CFB"
export const AES_CBC = /^http:\/\/www\.w3\.org\/2001\/04\/xmlenc#aes(128|192|256)-cbc$/u
export const AES_GCM = /^http:\/\/www\.w3\.org\/2009\/xmlenc11#aes(128|192|256)-gcm$/u
export const PBKDF2 = /^(?:PBKDF2|urn:oasis:names:tc:opendocument:xmlns:manifest:1\.0#pbkdf2)$/u
export const ARGON2ID = /[:#]argon2id$/u

// Whether a password can open a package encrypted as `encryption` says (OdfOpenResult.encryption): its ciphers and
// key derivations are ones read here, and neither OpenPGP keys nor the zip's own encryption are used.
export function odfEncryptionReadable(encryption: OdfEncryption): boolean {
	return (
		!encryption.openPgp &&
		encryption.zipEntries.length === 0 &&
		encryption.entries.length > 0 &&
		encryption.algorithms.every(name => name === BLOWFISH || AES_CBC.test(name) || AES_GCM.test(name)) &&
		encryption.keyDerivations.every(name => PBKDF2.test(name) || ARGON2ID.test(name))
	)
}

export type OdfPasswordState = "plain" | "password" | "unreadable"

// What a file needs before it opens: nothing (also a file that is not an ODF package at all: its reader says what
// it is), a password, or nothing helps (an encryption not read here). Reads the zip directory and the manifest only.
export async function odfPasswordState(source: ByteSource): Promise<OdfPasswordState> {
	const opened = await OdfPackage.open(source)

	if (opened.ok || opened.reason !== "encrypted") return "plain"

	return opened.encryption !== undefined && odfEncryptionReadable(opened.encryption) ? "password" : "unreadable"
}

// Whether a package is sealed under a password: every content stream (all but mimetype, META-INF and directories)
// is listed in its manifest with encryption data. Reads the zip directory and the manifest only.
export async function isSealedOdfPackage(bytes: Uint8Array): Promise<boolean> {
	try {
		const archive = await ZipArchive.open(bytesSource(bytes))
		const manifestEntry = archive.get(MANIFEST_PATH)

		if (manifestEntry === undefined) return false

		const manifest = parseManifest(await archive.read(manifestEntry))
		const encrypted = new Set(manifest.entries.filter(entry => entry.encryption !== undefined).map(entry => entry.fullPath))
		let streams = 0

		for (const entry of archive.entries) {
			if (entry.name === "mimetype" || entry.name.startsWith("META-INF/") || entry.name.endsWith("/")) continue
			if (!encrypted.has(entry.name)) return false

			streams++
		}

		return streams > 0
	} catch {
		return false
	}
}
