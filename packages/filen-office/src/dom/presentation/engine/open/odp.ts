import { unlockOdfPackage, type OdfSealing } from "../../../../core/odf/crypto"
import { odfPasswordState } from "../../../../core/odf/encryption"
import { isFlatOdf, unflattenOdp } from "../../../../core/odp/flat"
import { openOdp, type OdpParts } from "../../../../core/odp/read/document"
import { bytesSource, MEDIA_LIMITS, PRESENTATION_ZIP_LIMITS } from "../../../../core/opc/index"
import { DEFAULT_PRESENTATION_BUDGETS } from "../../../../core/presentation/budget"
import { PresentationError, refused, type Deck } from "../../../../core/presentation/model"
import type { OpenCapability, OpenOutcome, OpenRequest } from "../../engine"

// Opens an OpenDocument presentation (.odp, .otp) into a session, from bytes or a range source. Pages are parsed on
// demand through the deck's parts (odpParts), which the view capability reads like a PresentationML deck's. A
// password-encrypted package (ODF 1.3 Part 2 §4.8–§4.12) asks for its password and is decrypted here, in the worker
// that keeps the key: the plain package it holds opens like any other, its saves sealed again under the password.
// An encryption no password opens (OpenPGP keys, the zip's own, a cipher not read) is refused. A flat XML document
// (.fodp) opens as the package it describes, held in memory (core/odp/flat.ts), and its saves are written flat again.

const parts = new WeakMap<Deck, OdpParts>()
const flats = new WeakSet<Deck>()
// A flat document is read whole: its pictures are inline, so it is held to the non-media total a package is.
const FLAT_MAX_BYTES = MEDIA_LIMITS.nonMediaTotal
const sealings = new WeakMap<Deck, OdfSealing>()
const passwords = new WeakMap<Deck, string>()

// The parts of a deck this opener opened (the package, the scanned content, the lazy page parse), or undefined.
export function odpParts(deck: Deck): OdpParts | undefined {
	return parts.get(deck)
}

// After a save's rebase the deck reads through the parts of its saved file.
export function bindOdpParts(deck: Deck, odp: OdpParts): void {
	parts.set(deck, odp)
}

// The sealing a password-encrypted deck opened with, which its saves are sealed with, or undefined.
export function odpSealing(deck: Deck): OdfSealing | undefined {
	return sealings.get(deck)
}

// Whether a deck was opened from a flat XML document, which its saves write again.
export function isFlatOdpDeck(deck: Deck): boolean {
	return flats.has(deck)
}

// The open password of a password-encrypted deck (its PresentationML copy and PDF export are protected with it).
export function odpPassword(deck: Deck): string | undefined {
	return passwords.get(deck)
}

function opened(request: OpenRequest, deck: Deck, odp: OdpParts, encryption?: { sealing: OdfSealing; password: string }): OpenOutcome {
	parts.set(deck, odp)

	if (encryption !== undefined) {
		deck.protection.encrypted = { scheme: "odf" }
		sealings.set(deck, encryption.sealing)
		passwords.set(deck, encryption.password)
	}

	return {
		kind: "opened",
		deck,
		package: {
			format: "odp",
			variant: deck.variant,
			bytes: request.source.size,
			source: request.source,
			sourceKind: request.sourceKind,
			archive: odp.odf.archive,
			locks: 0,
			// The session drops the sealing and the open password when it closes.
			...(encryption === undefined
				? {}
				: {
						release: () => {
							sealings.delete(deck)
							passwords.delete(deck)
						}
					})
		}
	}
}

async function openEncrypted(request: OpenRequest): Promise<OpenOutcome> {
	if ((await odfPasswordState(request.source)) !== "password")
		return refused("unsupportedEncryption", "An encryption this app does not open")
	if (request.password === undefined) return { kind: "needsPassword" }

	// The decrypted streams held to the limits the deck opens with; a wrong password fails on the check stream alone.
	const unlocked = await unlockOdfPackage(request.source, request.password, {
		limits: { ...PRESENTATION_ZIP_LIMITS, maxEntries: DEFAULT_PRESENTATION_BUDGETS.zipEntries }
	})

	if (!unlocked.ok) {
		switch (unlocked.reason) {
			case "wrongPassword":
				return { kind: "needsPassword" }
			case "aborted":
				return refused("aborted", "unlock")
			case "unsupported":
				return refused("unsupportedEncryption", unlocked.message)
			case "damaged":
				return refused("damagedEncryption", unlocked.message)
		}
	}

	const plain = await openOdp(bytesSource(unlocked.bytes))

	if (plain.kind === "refused")
		// A plain package still encrypted is not what its manifest decrypts to.
		return plain.reason === "encrypted" ? refused("damagedEncryption", "The decrypted package is encrypted") : plain

	return opened(request, plain.deck, plain.parts, { sealing: unlocked.sealing, password: request.password })
}

async function openFlat(request: OpenRequest): Promise<OpenOutcome> {
	const size = request.source.size

	if (size > FLAT_MAX_BYTES) return refused("tooLarge", "A flat document over the size read whole")

	let zip: Uint8Array

	try {
		zip = await unflattenOdp(await request.source.read(0, size))
	} catch (error) {
		if (error instanceof PresentationError) return refused(error.reason, error.message)

		throw error
	}

	const odp = await openOdp(bytesSource(zip))

	if (odp.kind === "refused") return odp

	flats.add(odp.deck)

	return opened(request, odp.deck, odp.parts)
}

export const openOdpCapability: OpenCapability = {
	async open(request) {
		if (request.source.size > 0 && isFlatOdf(await request.source.read(0, Math.min(request.source.size, 64)))) return openFlat(request)

		const odp = await openOdp(request.source)

		if (odp.kind === "refused") return odp.reason === "encrypted" ? openEncrypted(request) : odp

		return opened(request, odp.deck, odp.parts)
	}
}
