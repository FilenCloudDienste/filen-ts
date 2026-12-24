import { create } from "zustand"
import type { GalleryItemTagged, InitialItem } from "@/components/drivePreview/gallery"
import { router } from "@/lib/router"
import type { DrivePath } from "@/hooks/useDrivePath"
import { getDriveItemPreviewType, isImagePreviewType, isUncheckedTransportStream } from "@/lib/previewType"
import { isFileItem } from "@/features/drive/driveSelectors"
import fileKindVerdicts from "@/lib/fileKindVerdicts"
import { VERDICT_MAX_RECORDS, type ContentVerdict } from "@filen/shared"

export type OpenPreviewParams = {
	items: GalleryItemTagged[]
	initialItem: InitialItem
}

// The guarded router (src/lib/router.ts) dedupes by navigation TARGET, and every preview open is the
// same "/drivePreview" string — so two opens inside NAV_DEDUPE_WINDOW_MS would collapse into a single
// push while BOTH had already seeded the store, stranding it with a session that has no screen. The
// open() guard would then never clear and the preview would stay dead for the rest of the process.
// Distinct sessions ARE distinct navigations; a genuinely double-fired tap is already dropped by
// open()'s own guard, which is the correct place for it (it knows an item is already showing).
let openSessionCounter = 0

export type DrivePreviewStore = {
	headerHeight: number | null
	currentItem: GalleryItemTagged | null
	currentIndex: number | null
	items: GalleryItemTagged[]
	initialScrollIndex: number
	drivePath: DrivePath | null
	// True from the moment the open gallery commits to leaving (its route pop was dispatched) until it
	// actually unmounts — i.e. for the length of the pop animation, during which its data deliberately
	// stays in the store to paint that animation. open() needs this to tell "a preview owns the screen"
	// apart from "a preview is on its way out".
	isLeaving: boolean
	setLeaving: (leaving: boolean) => void
	// An open() that landed during the leaving window. Replayed by endSession() once the outgoing
	// gallery unmounts; only the newest is kept, so the user's last tap wins.
	pendingOpen: OpenPreviewParams | null
	setHeaderHeight: (headerHeight: number | null) => void
	setCurrentIndex: (currentIndex: number | null) => void
	reset: () => void
	// Called by the gallery when it unmounts: clears the session and replays a parked open.
	endSession: () => void
	setCurrentItem: (fn: GalleryItemTagged | null | ((prev: GalleryItemTagged | null) => GalleryItemTagged | null)) => void
	setCurrentItems: (fn: GalleryItemTagged[] | ((prev: GalleryItemTagged[]) => GalleryItemTagged[])) => void
	// Pins what the `.ts` gate found as the verdict the file's page renders by, or a stream the platform's player
	// does not read.
	pinVerdict: (uuid: string, found: ContentVerdict | "unplayable") => void
	// Switches the open page of that file to the read-only text viewer ("Open as text" on the no-preview page).
	showAsText: (uuid: string) => void
	open(params: OpenPreviewParams): void
	// Whether the currently-open editable text preview has unsaved edits. Published by previewText;
	// read by the route-level unsaved-changes guard to decide whether to prompt on navigate-away.
	hasUnsavedEdits: boolean
	setHasUnsavedEdits: (value: boolean) => void
	// Saves the current editable text preview. Returns true once saved (so the guard can proceed to
	// leave), false if it could not save (e.g. offline) — in which case the guard keeps the user put.
	saveEdits: (() => Promise<boolean>) | null
	setSaveEdits: (fn: (() => Promise<boolean>) | null) => void
	// Whether the open text/code preview's document is scrolled far enough for its content to sit under
	// the transparent header. Drives the header scrim's fade — see headerScrim.
	//
	// A single flag rather than one per item because a text/code preview is ALWAYS a single-item
	// gallery: open() collapses those types to just the tapped file, so there is no page to swipe to
	// and no second document whose scroll position could be confused with this one.
	contentScrolled: boolean
	setContentScrolled: (value: boolean) => void
}

// Files the `.ts` gate found to be streams this platform's player does not read: no verdict says so, so this
// session keeps them (newest VERDICT_MAX_RECORDS) and a later open shows no preview without reading again. Per
// uuid, which a content change rotates.
const unplayableStreams = new Set<string>()

function rememberUnplayable(uuid: string): void {
	unplayableStreams.delete(uuid)
	unplayableStreams.add(uuid)

	const oldest = unplayableStreams.size > VERDICT_MAX_RECORDS ? unplayableStreams.values().next().value : undefined

	if (oldest !== undefined) {
		unplayableStreams.delete(oldest)
	}
}

// Each page renders by the verdicts known when the gallery opens (GalleryItemTagged.verdict); one recorded while
// it is open waits for the next open. The same array when no item has one.
function withOpenVerdicts(items: GalleryItemTagged[]): GalleryItemTagged[] {
	let stamped = items

	for (let index = 0; index < items.length; index++) {
		const item = items[index]

		if (item?.type !== "drive") {
			continue
		}

		const uuid = item.data.data.uuid
		const verdict = fileKindVerdicts.get(uuid)
		const unplayable = verdict === undefined && unplayableStreams.has(uuid)

		if (verdict !== undefined || unplayable) {
			if (stamped === items) {
				stamped = items.slice()
			}

			stamped[index] = verdict !== undefined ? { ...item, verdict } : { ...item, unplayable: true }
		}
	}

	return stamped
}

// Per-session state, cleared by reset(). A function so every session gets a fresh `items` array.
function initialSession() {
	return {
		currentIndex: null,
		currentItem: null,
		initialScrollIndex: 0,
		items: [],
		drivePath: null,
		hasUnsavedEdits: false,
		saveEdits: null,
		isLeaving: false,
		pendingOpen: null,
		contentScrolled: false
	} satisfies Partial<DrivePreviewStore>
}

export const useDrivePreviewStore = create<DrivePreviewStore>((set, get) => ({
	...initialSession(),
	headerHeight: null,
	setHeaderHeight(headerHeight) {
		set({
			headerHeight
		})
	},
	setCurrentIndex(currentIndex) {
		set({
			currentIndex
		})
	},
	reset() {
		set(initialSession())
	},
	setLeaving(leaving) {
		// Unwinding the latch also drops anything parked behind it: a dismissal that was BLOCKED (the
		// unsaved-changes prompt cancelled, or a failed save) keeps this gallery alive, so a tap that
		// landed during the prompt must not fire later when the user eventually does leave.
		set(leaving ? { isLeaving: true } : { isLeaving: false, pendingOpen: null })
	},
	endSession() {
		const pending = get().pendingOpen

		get().reset()

		if (pending) {
			get().open(pending)
		}
	},
	setCurrentItem(fn) {
		set(state => ({
			currentItem: typeof fn === "function" ? fn(state.currentItem) : fn
		}))
	},
	setCurrentItems(fn) {
		set(state => ({
			items: typeof fn === "function" ? fn(state.items) : fn
		}))
	},
	pinVerdict(uuid, found) {
		if (found === "unplayable") {
			rememberUnplayable(uuid)
		}

		const pin = (item: GalleryItemTagged): GalleryItemTagged =>
			item.type !== "drive" || item.data.data.uuid !== uuid || item.verdict !== undefined || item.unplayable
				? item
				: found === "unplayable"
					? { ...item, unplayable: true }
					: { ...item, verdict: found }

		set(state => ({
			items: state.items.map(pin),
			currentItem: state.currentItem ? pin(state.currentItem) : null
		}))
	},
	showAsText(uuid) {
		const show = (item: GalleryItemTagged): GalleryItemTagged =>
			item.type === "drive" && item.data.data.uuid === uuid ? { ...item, asText: true } : item

		set(state => ({
			items: state.items.map(show),
			currentItem: state.currentItem ? show(state.currentItem) : null
		}))
	},
	setHasUnsavedEdits(value) {
		set({
			hasUnsavedEdits: value
		})
	},
	setSaveEdits(fn) {
		set({
			saveEdits: fn
		})
	},
	setContentScrolled(value) {
		set({
			contentScrolled: value
		})
	},
	open({ items, initialItem }) {
		if (get().currentIndex !== null || get().currentItem !== null) {
			// A gallery that has committed to leaving still holds the store for the length of its pop
			// animation, so this tap would otherwise be swallowed — and "close the preview, tap the next
			// photo" is a routine gesture, not a mis-tap. Park it; endSession() replays it the moment the
			// outgoing gallery unmounts. While a preview is genuinely VISIBLE the same call is a
			// double-fired tap and stays dropped.
			if (get().isLeaving) {
				set({
					pendingOpen: {
						items,
						initialItem
					}
				})
			}

			return
		}

		// Without its metadata a file has neither a name to type it by nor a key to read it with.
		if (initialItem.type === "drive" && !initialItem.data.item.data.decryptedMeta) {
			return
		}

		const itemsFiltered = withOpenVerdicts(
			((): GalleryItemTagged[] => {
				if (initialItem.type === "external") {
					return [
						{
							type: "external",
							data: initialItem.data
						}
					]
				}

				// Opened as text from the item menu: a read-only text page of just that file, whatever its type.
				if (initialItem.data.asText) {
					return [
						{
							type: "drive",
							data: initialItem.data.item,
							asText: true
						}
					]
				}

				const base = initialItem.data.item
				const basePreviewType = getDriveItemPreviewType(base)

				// If it's a docx, text, pdf, or code file, we won't show the gallery and just show that file, so we return an array with just that file as the item to render.
				// A file no viewer takes opens alone too, on its no-preview page, and so does a `.ts`/`.mts` a read could
				// still find to be a transport stream, behind its gate.
				if (
					basePreviewType === "unknown" ||
					basePreviewType === "docx" ||
					basePreviewType === "text" ||
					basePreviewType === "pdf" ||
					basePreviewType === "code" ||
					isUncheckedTransportStream(
						base.data.decryptedMeta?.name ?? "",
						base.data.decryptedMeta?.mime,
						base.data.size,
						fileKindVerdicts.get(base.data.uuid)
					)
				) {
					return [
						{
							type: "drive",
							data: initialItem.data.item
						}
					]
				}

				// The photos grid (its only opener) is already filtered with isPhotoGridItem.
				if (initialItem.data.drivePath.type === "photos") {
					return items
				}

				return items.filter(item => {
					if (item.type !== "drive" || !isFileItem(item.data) || !item.data.data.decryptedMeta) {
						return false
					}

					const type = getDriveItemPreviewType(item.data)

					return isImagePreviewType(type) || type === "video" || type === "audio"
				})
			})()
		)

		const initialScrollIndex =
			initialItem.type === "external"
				? 0
				: itemsFiltered.findIndex(i => (i.type === "drive" ? i.data.data.uuid === initialItem.data.item.data.uuid : false))
		const initItem = itemsFiltered[initialScrollIndex]

		if (!initItem) {
			return
		}

		get().reset()

		set({
			currentItem: initItem,
			items: itemsFiltered,
			initialScrollIndex,
			currentIndex: initialScrollIndex,
			drivePath: initialItem.type === "drive" ? initialItem.data.drivePath : null
		})

		openSessionCounter++

		router.push({
			pathname: "/drivePreview",
			params: {
				session: String(openSessionCounter)
			}
		})
	}
}))

export default useDrivePreviewStore
