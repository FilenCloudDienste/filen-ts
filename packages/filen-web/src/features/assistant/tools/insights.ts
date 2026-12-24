import { onlineManager } from "@tanstack/react-query"
import {
	joinNotes,
	listRest,
	OUTSIDE_DATES_ITEMS,
	PHOTOS_ITEMS,
	RECENT_ITEMS,
	recentsReachNote,
	unknownSizesNote
} from "@filen/shared/assistant"
import { storageSummary } from "@filen/shared"
import { queryClient } from "@/queries/client"
import { queryNow } from "@/queries/queryNow"
import { ACCOUNT_QUERY_KEY, ACCOUNT_STALE_TIME, fetchAccount } from "@/queries/account"
import { previewType } from "@/features/drive/lib/preview.logic"
import {
	mergePhotosListings,
	photosListingQueryKey,
	photosListingQueryOptions,
	photosListingReadThisSession,
	unreadPhotosRootCount,
	type PhotosListing,
	type PhotosRootFailure
} from "@/features/photos/queries/photos"
import { photosLibraryRoots } from "@/features/photos/lib/library"
import { shouldResetRootOnError } from "@/features/photos/lib/root"
import { asErrorDTO } from "@/lib/sdk/errors"
import { resolveOutermostRoots } from "@/lib/directoryRoots"
import { captureTimestamp } from "@/features/photos/lib/captureSort"
import { isPhotoItem } from "@/features/photos/lib/predicate"
import {
	cachedDriveRows,
	driveKind,
	driveName,
	optionalString,
	readUnsyncedListing,
	showDrive,
	UNSYNCED_LISTING_REUSE_MS,
	type ToolAdapter
} from "@/features/assistant/tools/entities"
import { AssistantToolError, isoDate, throwIfStopped } from "@/features/assistant/tools/format"
import { dateSelection, datesField, emptyDatesNote, selects } from "@/features/assistant/tools/dates"
import {
	directorySizes,
	inDriveSelection,
	listingFields,
	matchesKind,
	sortListing,
	type ListingSort
} from "@/features/assistant/tools/drive"

// The Recents screen's own listing and query. Its rows carry no location, so a path comes from the My Drive
// listings already cached, when they hold the item's ancestors.
export const recentItemsTool: ToolAdapter = async (input, scope) => {
	const selection = dateSelection(input, ["uploaded", "modified"], scope.calendar)
	const kind = optionalString(input, "kind")
	// The loop validated it against the enum.
	const sort = (optionalString(input, "sort") ?? "newest") as ListingSort
	const bySize = sort === "largest" || sort === "smallest"
	const recents = (await readUnsyncedListing("recents")).filter(item => !item.data.undecryptable)

	throwIfStopped(scope)

	const ofKind = recents.filter(item => matchesKind(item, kind))
	const kept = ofKind.filter(item => inDriveSelection(item, selection))
	const sizes = bySize ? await directorySizes(kept) : { sizes: new Map<string, number>(), unknown: 0 }

	throwIfStopped(scope)

	const items = sortListing(kept, sort, selection.field, sizes.sizes)
	const shown = items.slice(0, RECENT_ITEMS)
	// The latest files, when the dates left none (OUTSIDE_DATES_ITEMS).
	const newest =
		selection.range !== null && items.length === 0 && sort === "newest"
			? sortListing(ofKind, "newest", selection.field).slice(0, OUTSIDE_DATES_ITEMS)
			: []
	const wanted = new Set([...shown, ...newest].map(item => item.data.uuid))
	const paths = new Map<string, string | undefined>()

	if (wanted.size > 0) {
		for (const { item, path } of cachedDriveRows(row => wanted.has(row.data.uuid))) {
			paths.set(item.data.uuid, path)
		}
	}

	// Recents ages files out by upload time over a window the app is not told, so a period starting before its
	// oldest upload may or may not be complete: said as what the list holds, never as files missing from it.
	const oldest = recents.reduce((min, item) => Math.min(min, Number(item.data.timestamp)), Infinity)
	const reach =
		selection.bounds !== null && recents.length > 0 && selection.bounds.start < oldest
			? { note: recentsReachNote(isoDate(oldest)) }
			: {}

	const row = (item: (typeof recents)[number]) => {
		const path = paths.get(item.data.uuid)

		return {
			handle: showDrive(scope, item, path),
			name: driveName(item),
			kind: driveKind(item),
			...(path === undefined ? {} : { path }),
			...listingFields(item, { date: selection.field, size: bySize, directorySizes: sizes.sizes })
		}
	}

	return {
		value: {
			items: shown.map(row),
			...(newest.length === 0 ? {} : { newest: newest.map(row) }),
			...listRest(items.length, RECENT_ITEMS),
			...datesField(selection),
			...joinNotes(emptyDatesNote(selection, items.length, ofKind.length), reach, unknownSizesNote(sizes.unknown))
		}
	}
}

const HELD_PHOTOS_NOTE = "Photos could not be read again just now: recent changes may be missing from this list."

function unreadRootsNote(unread: number): { note?: string } {
	return unread === 0
		? {}
		: {
				note: `${String(unread)} of the user's Photos directories could not be read; photos in ${unread === 1 ? "it" : "them"} are not listed here.`
			}
}

// The Photos timeline's own listing, by the date it shows (captureTimestamp). One read this session is reused
// unless an event marked it stale; otherwise this is the walk opening Photos would run.
export const listPhotosTool: ToolAdapter = async (input, scope) => {
	const selection = dateSelection(input, ["taken"], scope.calendar)
	const kind = optionalString(input, "kind") ?? "any"
	const oldestFirst = optionalString(input, "sort") === "oldest"
	const roots = await photosLibraryRoots()

	if (roots.length === 0) {
		throw new AssistantToolError("Photos has no directory set up yet; the user chooses one on the Photos screen")
	}

	// The roots the grid lists. A listing restored from disk missed what changed while the app was closed, so it is
	// walked once; one whose walk the socket didn't cover is reused only for a turn's retries and follow-ups.
	const listed = await resolveOutermostRoots(roots)
	const reads = await Promise.allSettled(
		listed.map(root =>
			queryNow({
				...photosListingQueryOptions(root),
				staleTime: () => (photosListingReadThisSession(root) ? Infinity : UNSYNCED_LISTING_REUSE_MS)
			})
		)
	)

	throwIfStopped(scope)

	const listings: PhotosListing[] = []
	const failures: PhotosRootFailure[] = []

	for (const [index, read] of reads.entries()) {
		if (read.status === "fulfilled") {
			listings.push(read.value)
		} else {
			const rootUuid = listed[index] ?? ""
			// As the grid: photos listed earlier still show, unless their directory is gone.
			const held = shouldResetRootOnError(asErrorDTO(read.reason), onlineManager.isOnline())
				? undefined
				: queryClient.getQueryData<PhotosListing>(photosListingQueryKey(rootUuid))

			if (held !== undefined) {
				listings.push(held)
			}

			failures.push({ rootUuid, error: read.reason, held: held !== undefined })
		}
	}

	const [firstFailure] = failures

	// Likewise one directory that fails, or is gone, does not hide the others' photos.
	if (listings.length === 0 && firstFailure !== undefined) {
		throw firstFailure.error
	}

	const { photos } = mergePhotosListings(listings)
	const unread = unreadPhotosRootCount(failures, onlineManager.isOnline())

	// The listing also holds files only a content verdict could make a photo, or hide; the grid leaves those out too.
	const ofKind = photos.filter(photo => isPhotoItem(photo) && (kind === "any" || (previewType(photo) === "video") === (kind === "video")))
	const kept = ofKind.filter(photo => selects(selection, captureTimestamp(photo)))
	// The listing is newest first.
	const ordered = oldestFirst ? kept.toReversed() : kept

	return {
		value: {
			photos: ordered.slice(0, PHOTOS_ITEMS).map(photo => ({
				handle: showDrive(scope, photo, undefined),
				name: driveName(photo),
				taken: isoDate(captureTimestamp(photo))
			})),
			...listRest(ordered.length, PHOTOS_ITEMS),
			...datesField(selection),
			...joinNotes(
				emptyDatesNote(selection, kept.length, ofKind.length),
				unreadRootsNote(unread),
				failures.some(failure => failure.held) ? { note: HELD_PHOTOS_NOTE } : {}
			)
		}
	}
}

// The figures the storage meter shows, from the account the app already holds; read again only once the
// account query itself would be (a write marked it stale, or its stale time passed).
export const getStorageTool: ToolAdapter = async () => {
	const account = await queryNow({ queryKey: ACCOUNT_QUERY_KEY, queryFn: fetchAccount, staleTime: ACCOUNT_STALE_TIME })

	return { value: storageSummary(account) }
}
