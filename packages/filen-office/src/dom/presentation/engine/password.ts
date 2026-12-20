import { passwordOdfSealing, type OdfSealing } from "../../../core/odf/crypto"
import { isSealedOdfPackage } from "../../../core/odf/encryption"
import { flattenOdp } from "../../../core/odp/flat"
import { nativeDeflate } from "../../../core/docx/write/zip"
import { PresentationError, type Deck } from "../../../core/presentation/model"
import { packageSealer, type PackageSealer } from "../../encryption/seal"
import { passwordOfficeKey } from "../../encryption/webCrypto"
import type { CallContext, EngineSession } from "../engine"
import type { SetPasswordResult } from "../protocol"
import { deckTurn, markPasswordChanged, saveHistoryOf, type HeldSeal } from "../save"
import { sessionEdits } from "./edit"
import { isFlatOdpDeck, odpPassword, odpSealing } from "./open/odp"
import { pptPassword } from "./open/ppt"
import { pptxPassword } from "./open/pptx"

// Encrypt with Password: the password a deck's saves are sealed under from now on, chosen in this session in place of
// the one it opened with (null: saved without one). The next save writes the package whole even with no edit: a
// PresentationML deck sealed as Agile (MS-OFFCRYPTO §2.3.4.10) under a new key, an OpenDocument one per entry with
// AES-256-CBC (ODF 1.3 Part 2 §4.8). The password and its key stay in this worker's session.

export interface Chosen {
	readonly password: string | null
	// Made at the first save that needs them; let go once the password changed again (or the session closed) and no
	// save sealing under them is still running.
	pptx?: Promise<{ readonly sealer: PackageSealer; release(): void }>
	odp?: Promise<OdfSealing>
	// Saves holding this password (holdChosen) and not yet ended.
	users: number
	dropped: boolean
}

const chosen = new WeakMap<Deck, Chosen>()

function releaseKey(own: Chosen): void {
	void own.pptx?.then(
		made => {
			made.release()
		},
		() => undefined
	)
}

function release(own: Chosen | undefined): void {
	if (own === undefined || own.dropped) return

	own.dropped = true

	if (own.users === 0) releaseKey(own)
}

// The password chosen in this session as it stands now (undefined: the one the deck opened with), held for a save
// that seals under it whatever the password does after, until end().
export interface HeldChosen {
	readonly chosen: Chosen | undefined
	end(): void
}

export function holdChosen(deck: Deck): HeldChosen {
	const own = chosen.get(deck)

	if (own === undefined) return { chosen: undefined, end: () => undefined }

	own.users++

	let ended = false

	return {
		chosen: own,
		end() {
			if (ended) return

			ended = true
			own.users--

			if (own.dropped && own.users === 0) releaseKey(own)
		}
	}
}

// The deck's password as it will be saved: the one chosen in this session, else the one it opened with.
export function deckPassword(deck: Deck): string | undefined {
	const own = chosen.get(deck)

	if (own !== undefined) return own.password ?? undefined

	return pptPassword(deck) ?? pptxPassword(deck) ?? odpPassword(deck)
}

// The Agile sealer of a PresentationML deck's save under the held password's key; undefined: the deck seals with the
// key it opened with.
export async function pptxSealer(own: Chosen | undefined): Promise<PackageSealer | undefined> {
	if (own === undefined) return undefined
	if (own.password === null) throw new PresentationError("failed", "no password to seal under")

	const password = own.password

	own.pptx ??= passwordOfficeKey(password).then(key => packageSealer(key))

	return (await own.pptx).sealer
}

// An OpenDocument deck's save sealed under the held password, else the sealing it opened with; checked to read as a
// sealed package.
async function sealOdp(zip: Uint8Array, deck: Deck, own: Chosen | undefined): Promise<Uint8Array> {
	let sealing: OdfSealing | undefined

	if (own === undefined) sealing = odpSealing(deck)
	else if (own.password !== null) {
		const password = own.password

		own.odp ??= passwordOdfSealing(password)
		sealing = await own.odp
	}

	if (sealing === undefined) throw new PresentationError("notImplemented", "seal without the deck's password")

	const deflate = nativeDeflate()
	const sealed = await sealing.seal(zip, deflate === undefined ? {} : { deflate })

	if (!(await isSealedOdfPackage(sealed))) throw new PresentationError("failed", "the sealed save is not an encrypted package")

	return sealed
}

// An OpenDocument deck's sealing as its password stands now, for one save; a flat XML deck, which holds no
// encryption, is written as one document instead.
export function holdOdpSeal(deck: Deck): HeldSeal {
	if (isFlatOdpDeck(deck)) return { seal: (zip, slicing) => flattenOdp(zip, { slicing }), end: () => undefined }

	const held = holdChosen(deck)

	return { seal: zip => sealOdp(zip, deck, held.chosen), end: held.end }
}

// The deck protected with `password` from its next save on, or (null) saved without one. In the deck's turn, after
// the commands before it.
export async function setDeckPassword(context: CallContext, password: string | null): Promise<SetPasswordResult> {
	const { session } = context
	const deck = session.deck

	if (deck.gate.length > 0) return { ok: false, refusal: "viewOnly" }
	if (deck.format === "ppt" || isFlatOdpDeck(deck)) return { ok: false, refusal: "unsupported" }
	if (password === "") return { ok: false, refusal: "protectionInvalid" }

	// The history a save reads (made here when no command made it yet).
	sessionEdits(session)

	return await deckTurn<SetPasswordResult>(deck, async () => {
		const before = chosen.get(deck)
		const encrypted = password !== null

		// Removing a password the deck never had changes nothing.
		if (!encrypted && deck.protection.encrypted === undefined && before === undefined) return { ok: true, encrypted }

		release(before)

		if (before === undefined) watchClose(session)

		chosen.set(deck, { password, users: 0, dropped: false })
		if (encrypted) deck.protection.encrypted = { scheme: deck.format === "odp" ? "odf" : "agile" }
		else delete deck.protection.encrypted
		markPasswordChanged(session)
		session.emit({
			type: "changed",
			revision: saveHistoryOf(deck)?.revision ?? 0,
			dirty: true,
			slides: [],
			info: { protection: { writeProtected: deck.protection.modifyVerifier !== undefined, encrypted } }
		})

		return { ok: true, encrypted }
	})
}

function watchClose(session: EngineSession): void {
	session.onClose(() => {
		release(chosen.get(session.deck))
		chosen.delete(session.deck)
	})
}
