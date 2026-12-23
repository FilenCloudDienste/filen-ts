import type { AnyNormalDir } from "@filen/sdk-rs"
import { onlineManager } from "@tanstack/react-query"
import {
	choiceFor,
	driveItemName,
	findNameConflicts,
	nameCollisionKey,
	resolveNames,
	type ConflictChoice,
	type ConflictOperation,
	type HeldName,
	type NameConflict
} from "@filen/shared"
import type { DriveItem } from "@/types"
import cache from "@/lib/cache"
import logger from "@/lib/logger"
import prompts from "@/lib/prompts"
import { unlockedForegroundGate } from "@/lib/unlockedForeground"
import { t } from "@/lib/i18n"
import { normalParentUuidOf } from "@/lib/sdkUnwrap"
import { uploadNameSettler } from "@/lib/uploadNames"
import { accountQueryGet } from "@/queries/useAccount.query"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import drive from "@/features/drive/drive"
import { copyDestinationOf } from "@/features/drive/copyDestination"
import { driveItemsQueryGet, driveItemsQueryReadNormalParent } from "@/features/drive/queries/useDriveItems.query"

// Names moves and uploads clash with in the directory they go into: a file moved or uploaded onto another file's name
// takes its place on the server, and anything else is refused. One question answers a whole batch.

// By collision key.
type HeldNames = Map<string, HeldName<DriveItem>>

type BatchChoice = "replace" | "keepBoth" | "skip"

// Names the prompt lists before it stops.
const MAX_LISTED_NAMES = 5

// Unfiltered: hidden items hold names too. An undecryptable item is held by its uuid, which no name collides with.
function heldNamesOf(items: readonly DriveItem[]): HeldNames {
	return new Map(
		items.map(item => [nameCollisionKey(driveItemName(item)), { kind: item.type === "directory" ? "directory" : "file", item }])
	)
}

// What the cache holds of a directory, however old and whichever screen listed it, never a request.
function cachedListingOf(parentUuid: string): DriveItem[] | undefined {
	return (
		driveItemsQueryGet({ path: { type: "drive", uuid: parentUuid } }) ??
		driveItemsQueryGet({ path: { type: "favorites", uuid: parentUuid } }) ??
		driveItemsQueryGet({ path: { type: "links", uuid: parentUuid } }) ??
		(parentUuid === cache.rootUuid ? driveItemsQueryGet({ path: { type: "drive", uuid: null } }) : undefined)
	)
}

type DirectoryNames = {
	held: HeldNames
	// False for cached rows that may be out of date.
	isCurrent: boolean
}

// Offline or unreadable, the cached rows; null when none are held: the caller then goes on without a check.
async function namesHeldIn(parentUuid: string): Promise<DirectoryNames | null> {
	if (onlineManager.isOnline()) {
		try {
			return { held: heldNamesOf(await driveItemsQueryReadNormalParent(parentUuid)), isCurrent: true }
		} catch (e) {
			logger.warn("drive", "name conflict check: listing read failed", { error: e, parentUuid })
		}
	}

	const cached = cachedListingOf(parentUuid)

	return cached === undefined ? null : { held: heldNamesOf(cached), isCurrent: false }
}

// namesHeldIn with the full-screen loader up, so nobody leaves or taps on while the directory is read. Names answered
// from the held listing show none.
async function namesHeldInBehindLoader(parentUuid: string): Promise<DirectoryNames | null> {
	const read = namesHeldIn(parentUuid)
	const isWaiting = await Promise.race([
		read.then(() => false),
		new Promise<boolean>(resolve => {
			setTimeout(() => {
				resolve(true)
			}, 0)
		})
	])

	if (isWaiting) {
		await runWithLoading(() => read)
	}

	return await read
}

// The names uploads take, one set of collision keys per batch and by directory, from its conflict check until it has
// settled: no listing holds them yet, but a check made meanwhile must see them. A check reads them and claims its own in
// one synchronous step, so two batches never both take a name.
const uploadClaims = new Map<string, Set<ReadonlySet<string>>>()

function isClaimed(parentUuid: string, key: string, except?: ReadonlySet<string>): boolean {
	for (const claim of uploadClaims.get(parentUuid) ?? []) {
		if (claim !== except && claim.has(key)) {
			return true
		}
	}

	return false
}

function withUploadClaims(held: HeldNames, parentUuid: string): HeldNames {
	const names: HeldNames = new Map(held)

	for (const claim of uploadClaims.get(parentUuid) ?? []) {
		for (const key of claim) {
			if (!names.has(key)) {
				names.set(key, { kind: "file" })
			}
		}
	}

	return names
}

// Returns the release.
function addUploadClaim(parentUuid: string, claim: ReadonlySet<string>): () => void {
	const claims = uploadClaims.get(parentUuid) ?? new Set()

	claims.add(claim)
	uploadClaims.set(parentUuid, claims)

	return () => {
		claims.delete(claim)

		if (claims.size === 0 && uploadClaims.get(parentUuid) === claims) {
			uploadClaims.delete(parentUuid)
		}
	}
}

// Whether a file or directory in `parent`, or an upload into it, has `name`. Throws when the directory can't be read.
export async function isNameTaken(parent: AnyNormalDir, name: string): Promise<boolean> {
	const parentUuid = parent.inner[0].uuid
	const key = nameCollisionKey(name)

	return heldNamesOf(await driveItemsQueryReadNormalParent(parentUuid)).has(key) || isClaimed(parentUuid, key)
}

// Each conflict's part of the batch's one answer. A held file is replaced once: another item of the batch under its
// name, or one that clashes only within the batch, keeps both.
function choicesOf(
	conflicts: readonly NameConflict[],
	held: HeldNames,
	operation: ConflictOperation,
	answer: BatchChoice
): ConflictChoice[] {
	const replaced = new Set<string>()

	return conflicts.map(conflict => {
		const choice = choiceFor(conflict, operation, answer)

		if (choice !== "replace") {
			return choice
		}

		const key = nameCollisionKey(conflict.name)

		if (!held.has(key) || replaced.has(key)) {
			return "keepBoth"
		}

		replaced.add(key)

		return choice
	})
}

// The one answer for `conflicts` (never empty), null when the prompt was dismissed.
async function askNameConflicts({
	operation,
	parent,
	conflicts,
	held
}: {
	operation: ConflictOperation
	parent: AnyNormalDir
	conflicts: readonly NameConflict[]
	held: HeldNames
}): Promise<BatchChoice | null> {
	const destination = copyDestinationOf(parent).name
	const ifReplaced = choicesOf(conflicts, held, operation, "replace")
	const offersReplace = ifReplaced.includes("replace")
	const message: string[] = []

	if (conflicts.length > 1) {
		const listed = conflicts.slice(0, MAX_LISTED_NAMES).map(conflict => conflict.name)

		message.push([...listed, ...(conflicts.length > listed.length ? ["…"] : [])].join("\n"))
	}

	if (offersReplace) {
		message.push(
			t(accountQueryGet()?.versioningEnabled === false ? "name_conflict_replace_unversioned" : "name_conflict_replace_versioned")
		)

		if (ifReplaced.includes("keepBoth")) {
			message.push(t("name_conflict_replace_partly"))
		}
	}

	return await prompts.choose<BatchChoice>({
		title:
			conflicts.length === 1
				? t("name_conflict_title", { name: conflicts[0]?.name ?? "", destination })
				: t("name_conflicts_title", { count: conflicts.length, destination }),
		...(message.length > 0 ? { message: message.join("\n\n") } : {}),
		choices: [
			...(offersReplace ? [{ value: "replace" as const, text: t("name_conflict_replace"), destructive: true }] : []),
			{ value: "keepBoth", text: t("name_conflict_keep_both") },
			{ value: "skip", text: t("name_conflict_skip") }
		],
		cancelText: t("cancel"),
		// The directory may have taken long to read: never over the biometric lock.
		gate: unlockedForegroundGate
	})
}

export type PlannedMove = {
	item: DriveItem
	// Keep both: the name it moves under.
	newName?: string
}

// What the listing cache holds of the directories the clashing items are in, never a request: Keep both renames an item
// where it is first, so its new name must be free there too. The server refuses a name this misses.
function sourceNamesOf(items: readonly DriveItem[]): HeldNames {
	const names: HeldNames = new Map()
	const parents = new Set(items.map(normalParentUuidOf))

	for (const parentUuid of parents) {
		if (parentUuid === null) {
			continue
		}

		for (const [key, name] of heldNamesOf(cachedListingOf(parentUuid) ?? [])) {
			names.set(key, name)
		}
	}

	return names
}

// The moves to make for `items` into `newParent`, those the user skips left out; null when the prompt was dismissed and
// nothing is to change. The question is asked with no loader over the screen.
export async function planMove({
	items,
	newParent
}: {
	items: readonly DriveItem[]
	newParent: AnyNormalDir
}): Promise<PlannedMove[] | null> {
	const parentUuid = newParent.inner[0].uuid
	const listed = await namesHeldInBehindLoader(parentUuid)

	if (listed === null) {
		return items.map(item => ({ item }))
	}

	const alreadyThere = new Map<string, DriveItem>()

	// Cached rows may show an item that has left since, and it must still move back.
	if (listed.isCurrent) {
		for (const { item } of listed.held.values()) {
			if (item !== undefined) {
				alreadyThere.set(item.data.uuid, item)
			}
		}
	}

	// An item that got there meanwhile (a retry after a part of the batch failed) as it is now: it clashes with nothing,
	// and moving it does nothing.
	const moving = items.map(item => alreadyThere.get(item.data.uuid) ?? item)
	const held = withUploadClaims(listed.held, parentUuid)
	const candidates = moving.map(item => ({ name: driveItemName(item), isDirectory: item.type === "directory", uuid: item.data.uuid }))
	const conflicts = findNameConflicts(candidates, held)

	if (conflicts.length === 0) {
		return moving.map(item => ({ item }))
	}

	const answer = await askNameConflicts({ operation: "move", parent: newParent, conflicts, held })

	if (answer === null) {
		return null
	}

	const clashing = conflicts.flatMap(({ index }) => moving[index] ?? [])
	const names = resolveNames({
		candidates,
		held: new Map([...sourceNamesOf(clashing), ...held]),
		conflicts,
		answer: { choices: choicesOf(conflicts, held, "move", answer), nested: "keepBoth" }
	})

	return moving.flatMap((item, index) => {
		const name = names[index]

		if (name === undefined || name.action === "skip") {
			return []
		}

		return [name.action === "rename" ? { item, newName: name.name } : { item }]
	})
}

// No call moves and renames at once: the item is renamed where it is first, and named back when the move then fails.
export async function runPlannedMove({ item, newName }: PlannedMove, newParent: AnyNormalDir): Promise<void> {
	const originalName = item.data.decryptedMeta?.name

	if (newName === undefined || originalName === undefined) {
		await drive.move({ item, newParent })

		return
	}

	const renamed = await drive.rename({ item, newName })

	try {
		await drive.move({ item: renamed, newParent })
	} catch (e) {
		await drive.rename({ item: renamed, newName: originalName }).catch(error => {
			logger.warn("drive", "renaming back after a failed move failed", { error, uuid: item.data.uuid })
		})

		throw e
	}
}

export type PlannedUploadNames = {
	// Into the names asked about.
	skipped: ReadonlySet<number>
	// See uploadNameSettler.
	settle: (name: string) => string
	// To call once every upload has settled: until then other checks see the batch's names as taken.
	release: () => void
}

// The names files expected to upload into `parent` as `names` get. Names it holds are asked about; names that repeat
// within the batch are numbered without a question. Null when the prompt was dismissed and nothing is to upload.
// `behindLoader`: for a screen that must stay as it is until its files are taken.
export async function planUploadNames({
	parent,
	names,
	behindLoader = false
}: {
	parent: AnyNormalDir
	names: readonly string[]
	behindLoader?: boolean
}): Promise<PlannedUploadNames | null> {
	const parentUuid = parent.inner[0].uuid
	const listed = await (behindLoader ? namesHeldInBehindLoader(parentUuid) : namesHeldIn(parentUuid))
	const held = withUploadClaims(listed?.held ?? new Map(), parentUuid)
	const conflicts = findNameConflicts(
		names.map(name => ({ name, isDirectory: false })),
		held
	).filter(conflict => held.has(nameCollisionKey(conflict.name)))
	const skipped = new Set<number>()
	const replace = new Set<string>()
	// The names uploaded under as they are, claimed before asking; the others follow as they are given out.
	const claim = new Set(names.map(nameCollisionKey).filter(key => !held.has(key)))
	const release = addUploadClaim(parentUuid, claim)

	if (conflicts.length > 0) {
		const answer = await askNameConflicts({ operation: "upload", parent, conflicts, held })

		if (answer === null) {
			release()

			return null
		}

		choicesOf(conflicts, held, "upload", answer).forEach((choice, position) => {
			const conflict = conflicts[position]

			if (conflict === undefined) {
				return
			}

			if (choice === "skip") {
				skipped.add(conflict.index)
			} else if (choice === "replace") {
				const key = nameCollisionKey(conflict.name)

				replace.add(key)
				claim.add(key)
			}
		})
	}

	const settle = uploadNameSettler({
		names,
		held: { has: key => held.has(key) || isClaimed(parentUuid, key, claim) },
		replace
	})

	return {
		skipped,
		settle: name => {
			const settled = settle(name)

			claim.add(nameCollisionKey(settled))

			return settled
		},
		release
	}
}
