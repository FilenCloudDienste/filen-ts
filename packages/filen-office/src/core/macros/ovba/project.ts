import { decodeCodepage } from "../../text/codepage"
import { MACRO_PROJECT_LIMITS } from "../limits"
import { OvbaError } from "./decompress"

// The `PROJECT` stream ([MS-OVBA] §2.3.1): MBCS text in PROJECTCODEPAGE, one
// `Key=Value` property per line, then the `[Host Extender Info]` and `[Workspace]` sections, which are ignored.
// It tells document modules (Document=), class modules (Class=) and forms (BaseClass=) apart; the dir stream stays
// authoritative for which modules exist and which are procedural (modules.ts).
//
// CMG, DPB and GC are obfuscated with the [MS-OVBA] §2.4.3 data encryption, which is an obfuscation keyed by the
// stream itself, not a secret. DPB (the project password) and GC (the visibility state) say whether Office locks the
// project for viewing; that is a UI lock, and the source is shown anyway. A value that does not decode reads
// as locked, which only changes a label.
//
// The stream is not covered by legacy or agile signatures, so nothing here is trusted beyond the module
// kinds, and those only where the dir stream agrees.

export type OvbaProjectModuleKind = "standard" | "document" | "class" | "form"

export interface OvbaProjectStream {
	// ID=, without its quotes.
	readonly id: string | undefined
	// Name=, without its quotes.
	readonly name: string | undefined
	// Module kinds by lower-cased module name (VBA names compare case-insensitively). A name listed twice with
	// different kinds is corrupt.
	readonly modules: ReadonlyMap<string, OvbaProjectModuleKind>
	// DPB= present and decoding to a password (or not decoding at all).
	readonly passwordProtected: boolean
	// GC= decoding to "not visible" (or not decoding at all).
	readonly hidden: boolean
	// Either of the two: Office may ask for the password before it shows the code. Only a label.
	readonly lockedForViewing: boolean
}

const KINDS: ReadonlyMap<string, OvbaProjectModuleKind> = new Map([
	["module", "standard"],
	["document", "document"],
	["class", "class"],
	["baseclass", "form"]
])

function unquote(value: string): string {
	return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value
}

// [MS-OVBA] §2.4.3.3 decryption of a hex string; undefined when it does not decode. The data length declared
// inside is bounded by the hex text, never trusted for an allocation.
export function decryptProjectData(hexText: string): Uint8Array | undefined {
	if (hexText.length % 2 !== 0 || hexText.length < 2 * 7 || !/^[0-9A-Fa-f]+$/.test(hexText)) {
		return undefined
	}

	const bytes = new Uint8Array(hexText.length / 2)

	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = Number.parseInt(hexText.slice(2 * i, 2 * i + 2), 16)
	}

	const seed = bytes[0]!
	const versionEnc = bytes[1]!
	const projKeyEnc = bytes[2]!

	if ((seed ^ versionEnc) !== 2) {
		return undefined
	}

	let unencryptedByte1 = seed ^ projKeyEnc
	let encryptedByte1 = projKeyEnc
	let encryptedByte2 = versionEnc
	let pos = 3

	const next = (): number => {
		const byteEnc = bytes[pos++]!
		const byte = byteEnc ^ ((encryptedByte2 + unencryptedByte1) & 0xff)

		encryptedByte2 = encryptedByte1
		encryptedByte1 = byteEnc
		unencryptedByte1 = byte

		return byte
	}

	const ignoredLength = (seed & 6) / 2

	if (pos + ignoredLength + 4 > bytes.length) {
		return undefined
	}

	for (let i = 0; i < ignoredLength; i++) {
		next()
	}

	let length = 0

	for (let i = 0; i < 4; i++) {
		length += next() * 256 ** i
	}

	if (length !== bytes.length - pos) {
		return undefined
	}

	const data = new Uint8Array(length)

	for (let i = 0; i < length; i++) {
		data[i] = next()
	}

	return data
}

// Parses the PROJECT stream. Throws OvbaError: "limit" when the stream is over the per-stream cap, "corrupt" when
// a module is given two different kinds.
export function parseProjectStream(data: Uint8Array, codepage: number): OvbaProjectStream {
	if (data.length > MACRO_PROJECT_LIMITS.decompressedPerStream) {
		throw new OvbaError("limit", "The macro project's PROJECT stream is larger than the limit")
	}

	const text = decodeCodepage(data, 0, data.length, codepage)
	const modules = new Map<string, OvbaProjectModuleKind>()
	let id: string | undefined
	let name: string | undefined
	let dpb: string | undefined
	let gc: string | undefined
	let start = 0

	while (start < text.length) {
		let end = start

		while (end < text.length && text[end] !== "\r" && text[end] !== "\n") {
			end++
		}

		const line = text.slice(start, end)

		start = text[end] === "\r" && text[end + 1] === "\n" ? end + 2 : end + 1

		// The properties end at the first section header.
		if (line.startsWith("[")) {
			break
		}

		const equals = line.indexOf("=")

		if (equals <= 0) {
			continue
		}

		const key = line.slice(0, equals).trim().toLowerCase()
		const value = line.slice(equals + 1).trim()
		const kind = KINDS.get(key)

		if (kind !== undefined) {
			// Document=Name/&H00000000: the name ends at the slash.
			const moduleName = (kind === "document" ? value.split("/", 1)[0]! : value).trim().toLowerCase()

			if (moduleName.length === 0) {
				continue
			}

			const known = modules.get(moduleName)

			if (known !== undefined && known !== kind) {
				throw new OvbaError("corrupt", "The PROJECT stream gives a module two different kinds")
			}

			modules.set(moduleName, kind)

			continue
		}

		if (key === "id") {
			id = unquote(value)
		} else if (key === "name") {
			name = unquote(value)
		} else if (key === "dpb") {
			dpb = unquote(value)
		} else if (key === "gc") {
			gc = unquote(value)
		}
	}

	let passwordProtected = false

	if (dpb !== undefined) {
		const password = decryptProjectData(dpb)

		// No password is a single 0x00 byte ([MS-OVBA] §2.3.1.16).
		passwordProtected = password === undefined || password.length !== 1 || password[0] !== 0
	}

	let hidden = false

	if (gc !== undefined) {
		const visibility = decryptProjectData(gc)

		// Visible is a single 0xFF byte ([MS-OVBA] §2.3.1.17).
		hidden = visibility === undefined || visibility.length !== 1 || visibility[0] !== 0xff
	}

	return { id, name, modules, passwordProtected, hidden, lockedForViewing: passwordProtected || hidden }
}
