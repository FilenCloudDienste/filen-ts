import type { DirPublicLinkRW, FilePublicLink, PasswordState, PublicLinkExpiration } from "@filen/sdk-rs"
import { driveItemName } from "@filen/shared"
import { buildPublicLinkUrl as buildPublicLinkUrlString } from "@/features/publicLinks/lib/format.logic"
import { asDirectoryOrFile, isDirectoryItem, type DriveItem } from "@/features/drive/lib/item"
import { formatItemSize } from "@/features/drive/lib/format"
import type { DriveItemLinkStatus } from "@/features/drive/queries/drive"
import type { DriveKey } from "@/lib/i18n"
import { desktopPlatform } from "@/lib/desktop"
import { WEB_APP_ORIGIN } from "@/lib/webApp"

// Normalized shape the dialog's form reads from — collapses the dir/file field-name asymmetry
// (`enableDownload` vs `downloadable`) into one internal name.
export interface LinkFormState {
	downloadEnabled: boolean
	expiration: PublicLinkExpiration
	// Epoch ms the server reported; undefined for a link that never expires or whose expiry is not known yet.
	expiresAt: bigint | undefined
	passwordSet: boolean
}

// A user-driven password edit. Omitted entirely (the `password` key absent from LinkFormEdits) means
// "untouched" — the caller resends the existing PasswordState verbatim, because a `hashed` value
// can't be reconstructed from anything the client holds. "new" is a plaintext the user just typed;
// "cleared" is an explicit removal.
export type PasswordEdit = { kind: "new"; plaintext: string } | { kind: "cleared" }

export interface LinkFormEdits {
	downloadEnabled?: boolean
	expiration?: PublicLinkExpiration
	password?: PasswordEdit
}

// DirPublicLinkRW's download flag is `enableDownload`; FilePublicLink's is `downloadable` — mutually
// exclusive field names (never both present on the same object), so this is an exact structural
// probe, not a heuristic — mirrors features/drive/lib/item.ts's identical isFile ("chunks" in raw) check.
function isDirLink(status: DirPublicLinkRW | FilePublicLink): status is DirPublicLinkRW {
	return "enableDownload" in status
}

export function readLinkForm(status: DirPublicLinkRW | FilePublicLink): LinkFormState {
	return {
		downloadEnabled: isDirLink(status) ? status.enableDownload : status.downloadable,
		expiration: status.expiration,
		expiresAt: status.expiration === "never" ? undefined : status.expiresAt,
		passwordSet: status.password.type !== "none"
	}
}

function resolvePassword(current: PasswordState, edit: PasswordEdit | undefined): PasswordState {
	if (edit === undefined) {
		return current
	}

	if (edit.kind === "cleared") {
		return { type: "none" }
	}

	// PasswordState's "known" arm is adjacently tagged (`{ type: "known"; data: string }`) — the
	// plaintext the user typed goes in `data`; the SDK hashes+salts it server-side.
	return { type: "known", data: edit.plaintext }
}

// Maps the normalized form edits back onto the right field name per item type and resolves the
// password per the untouched/new/cleared rule above. Every other field (linkUuid/salt/linkKey/
// linkKeyVersion) survives from `current` unchanged via the spread. Takes and returns the tagged
// {type, status} union (not a bare DirPublicLinkRW | FilePublicLink with a separate item-type
// parameter) so the dir/file branch is a real discriminated-union narrow — TypeScript can't
// correlate two independently-typed parameters, and this project's lint forbids the `as` cast that
// would otherwise be needed. Mirrors filen-mobile's own updatePublicLink, which takes the identical
// tagged shape for the identical reason.
export function buildLinkUpdate(current: DriveItemLinkStatus, edits: LinkFormEdits): DriveItemLinkStatus {
	const password = resolvePassword(current.status.password, edits.password)
	const expiration = edits.expiration ?? current.status.expiration
	// The server sets the expiry anew only when the expiration changes, so the reported one ends with it.
	const expiryKept = expiration === current.status.expiration

	if (current.type === "directory") {
		const { expiresAt, ...status } = current.status

		return {
			type: "directory",
			status: {
				...status,
				...(expiryKept && expiresAt !== undefined ? { expiresAt } : {}),
				password,
				expiration,
				enableDownload: edits.downloadEnabled ?? status.enableDownload
			}
		}
	}

	const { expiresAt, ...status } = current.status

	return {
		type: "file",
		status: {
			...status,
			...(expiryKept && expiresAt !== undefined ? { expiresAt } : {}),
			password,
			expiration,
			downloadable: edits.downloadEnabled ?? status.downloadable
		}
	}
}

// No recipient can open the desktop app's own origin, so its links point at the web app instead. Every copied,
// shared or chat-attached link is built below.

// A file link's key is the ITEM's own decrypted metadata key (FilePublicLink itself carries no key
// field); a directory link's key is the LINK's own linkKey (absent until the link finishes
// provisioning). Returns null rather than throwing when the needed key isn't available — the caller
// degrades the URL field/copy action, not the whole panel. The item is narrowed through
// asDirectoryOrFile first, like createLink/updateLink and the link-status fetch, so a Shared-by-me arm
// builds its URL too. Both `type`s are checked together (not `base.type === status.type` as a single
// boolean) so each independently narrows its own variable — a mismatch between the two falls through
// to the null case rather than reading a field that doesn't exist on the other arm. The URL shape
// itself (NEW path-based format, key hex-encoded in the fragment) is owned by
// features/publicLinks/lib/format.logic.ts — the same module the /f/ /d/ route and the chat recognizer
// parse with, so a built link always round-trips.

export function buildPublicLinkUrl(item: DriveItem, status: DriveItemLinkStatus): string | null {
	const base = asDirectoryOrFile(item)
	const origin = desktopPlatform() === undefined ? location.origin : WEB_APP_ORIGIN

	if (base.type === "file" && status.type === "file") {
		const key = base.data.decryptedMeta?.key

		if (key === undefined) {
			return null
		}

		return buildPublicLinkUrlString("file", status.status.linkUuid, key, origin)
	}

	if (base.type === "directory" && status.type === "directory") {
		const linkKey = status.status.linkKey

		if (linkKey === undefined) {
			return null
		}

		return buildPublicLinkUrlString("directory", status.status.linkUuid, linkKey, origin)
	}

	return null
}

// Public links require a subscription (mobile parity — filen-mobile/src/features/publicLink/screen.tsx's
// own `userIsSubbed` gate) — a state rather than a plain boolean so "the account query hasn't
// resolved yet" is a distinct, explicit state from "resolved and not premium": the two render
// completely differently (a loading spinner vs. the subscription empty-state), and collapsing them
// would flash the gate at every account-query cold start. `isPro` (isProAccount of the account's subs, the
// backend's own isUserPro rule that also refuses the link server-side) is `undefined` for BOTH the
// pending and the error case (an error never overwrites previously-cached data, and there is none on a
// cold start), so the query's status tells the two apart: a failed read with nothing cached is "error"
// (the dialog offers a retry) rather than a spinner that never settles.
export type PremiumGateState = "loading" | "error" | "gated" | "allowed"

export function resolvePremiumGateState(isPro: boolean | undefined, accountStatus: "pending" | "error" | "success"): PremiumGateState {
	if (isPro === undefined) {
		return accountStatus === "error" ? "error" : "loading"
	}

	return isPro ? "allowed" : "gated"
}

// The dialog's item-hero header — name, type label, and (files only) a size line. A directory's true
// size needs the remote getDirSize read infoDialog.tsx makes for its size rows; this panel skips that
// fetch (nothing else here needs it) and just omits the size line for a directory, same degrade
// infoDialog uses while its own size row hasn't resolved yet.
export interface LinkHeroInfo {
	name: string
	typeLabelKey: DriveKey
	sizeLabel: string | null
}

export function resolveLinkHeroInfo(item: DriveItem): LinkHeroInfo {
	const isDirectory = isDirectoryItem(item)

	return {
		name: driveItemName(item),
		typeLabelKey: isDirectory ? "driveItemTypeDirectory" : "driveItemTypeFile",
		sizeLabel: isDirectory ? null : formatItemSize(item)
	}
}
