import { Fragment, useState, useCallback, useEffect } from "react"
import SafeAreaView from "@/components/ui/safeAreaView"
import useNotesQuery, { reuseRecentNotesRead, BASE_QUERY_KEY as NOTES_QUERY_KEY } from "@/features/notes/queries/useNotesQuery"
import { notesSorter } from "@/lib/sort"
import VirtualList, { type ListRenderItemInfo } from "@/components/ui/virtualList"
import ListEmpty, { NoResultsEmpty, LoadErrorEmpty } from "@/components/ui/listEmpty"
import Button from "@/components/ui/button"
import { type Note as TNote, type NoteTag } from "@/types"
import { run, pruneSelection, sortNoteTags } from "@filen/shared"
import { createNoteFlow, createTagFlow } from "@/features/notes/components/notesActions"
import { useNotesTagsSortBy } from "@/features/notes/notesTagsSortPreference"
import { tagDisplayName } from "@/lib/decryption"
import alerts from "@/lib/alerts"
import { TAB_LIST_CONTENT_CLASS } from "@/constants"
import { useLocalSearchParams, useFocusEffect } from "expo-router"
import Note, { type ListItem as NoteListItem, type DataItem as NoteDataItem } from "@/features/notes/components/note"
import useNotesStore from "@/features/notes/store/useNotes.store"
import useNotesTagsQuery, { reuseRecentNotesTagsRead, BASE_QUERY_KEY as NOTES_TAGS_QUERY_KEY } from "@/features/notes/queries/useNotesTags.query"
import { useShallow } from "zustand/shallow"
import {
	NOTES_VIEW_MODES,
	narrowNotesForViewMode,
	notesViewModeAwaitsUser
} from "@/features/notes/notesViewModes"
import { useNotesViewMode } from "@/features/notes/notesViewModePreference"
import { useStringifiedClient } from "@/lib/auth"
import Tag from "@/features/notes/components/tag"
import { useTranslation } from "react-i18next"
import Header from "@/features/notes/components/header"
import {
	filterNoteListItemsBySearchQuery,
	filterNoteTagsBySearchQuery,
	filterNotesByBlockedOwner,
	filterUntaggedNotes,
	withUntaggedTag,
	isUntaggedTagUuid,
	resolveNotesTag,
	UNTAGGED_TAG_UUID
} from "@/features/notes/utils"
import { LazyWrapper } from "@/components/lazyWrapper"
import useNotesOfflineStore from "@/features/notes/store/useNotesOffline.store"
import notesOffline from "@/features/notes/notesOffline"
import useBlockedUsers from "@/features/contacts/hooks/useBlockedUsers"
import logger from "@/lib/logger"
import useRefetchAfterSocketGap from "@/hooks/useRefetchAfterSocketGap"

const Notes = () => {
	const { t } = useTranslation()
	const blocked = useBlockedUsers()
	const [notesViewMode] = useNotesViewMode()
	const [tagsSortBy] = useNotesTagsSortBy()
	const { tagUuid } = useLocalSearchParams<{
		tagUuid?: string
	}>()
	// This component is also the root notes tab, which always reads on mount. A tag drill-down is pushed
	// over it and reuses a recent read.
	const notesQuery = useNotesQuery(tagUuid ? reuseRecentNotesRead : undefined)
	const notesTagsQuery = useNotesTagsQuery(tagUuid ? reuseRecentNotesTagsRead : undefined)
	const [searchQuery, setSearchQuery] = useState<string>("")

	useRefetchAfterSocketGap({
		reads: [
			{ queryKey: [NOTES_QUERY_KEY], read: notesQuery.refetch },
			{ queryKey: [NOTES_TAGS_QUERY_KEY], read: notesTagsQuery.refetch }
		]
	})

	// Read the DATA, never the last fetch's verdict (#103).
	//
	// `refetchOnMount: "always"` fires a doomed request the moment this screen opens offline. It
	// fails, and TanStack flips `status` to "error" while KEEPING whatever data the query already
	// held — including the full list restored from the persisted cache at boot. Gating on
	// `status === "success"` therefore threw away a complete, perfectly good offline list and left
	// the screen spinning on top of it, which is exactly what made notes marked for offline use
	// unreachable while offline.
	//
	// `status` still decides the SPINNER below, but only its "pending" value: pending means there is
	// genuinely nothing to draw yet, whereas "error" with data in hand means draw the data.
	const notesData = notesQuery.data
	const notesTagsData = notesTagsQuery.data

	const tag = resolveNotesTag({ tagUuid, tags: notesTagsData, untaggedName: t("untagged") })

	const isUntaggedScreen = tag !== null && isUntaggedTagUuid(tag.uuid)

	// A tag screen always shows that tag's notes — the offline/tags preference belongs to the root
	// list, not to a drilled-in tag. Derived here rather than lower down because it now selects which
	// notes the list is built from, not just which list renders.
	const viewMode = tag ? "notes" : notesViewMode
	const markedOffline = useNotesOfflineStore(useShallow(state => state.marked))
	// The shared view classifies notes against the signed-in user, so it needs the id the header
	// already reads for its selection flags.
	const userId = useStringifiedClient()?.userId
	const awaitsUser = notesViewModeAwaitsUser({ viewMode, userId })
	// String key rather than the array itself: the store hands back a fresh array identity on every
	// update, which would re-run the purge on unrelated churn.
	const selectedNoteUuidsKey = useNotesStore(state => state.selectedNotes.map(note => note.uuid).join(","))

	// Every list, count and sort key below reads this one: blocking an owner hides their notes from all of them.
	const unblockedNotes = notesData ? filterNotesByBlockedOwner(notesData, blocked) : []

	// #84: notes without any tag. Feeds the virtual "Untagged" row (count/activity/inflight) and the
	// sentinel-filtered screen.
	const untaggedNotes = filterUntaggedNotes(unblockedNotes)

	// The notes this view is built from, before grouping and search. Membership of THIS set is what
	// decides whether a note can be selected — search only hides rows, it does not remove them.
	const narrowedNotes = ((): TNote[] => {
		if (!notesData) {
			return []
		}

		// The virtual tag cannot go through group()'s uuid-based tag filter — pre-filter to the
		// untagged set instead and group untagged.
		if (isUntaggedScreen) {
			return untaggedNotes
		}

		return narrowNotesForViewMode({
			notes: unblockedNotes,
			viewMode,
			markedOffline,
			userId
		})
	})()

	const notes = ((): NoteListItem[] => {
		if (!notesData) {
			return []
		}

		// Every narrowed view (offline, shared) is the same list with fewer notes in it, so they all
		// keep the identical grouping (pinned / favorited / time buckets) rather than inventing a
		// second layout — what changes is which notes are in it, not how they read.
		const activeTag = tag && !isUntaggedScreen ? tag : undefined
		const notesForTag = activeTag ? narrowedNotes.filter(note => note.tags.some(t => t.uuid === activeTag.uuid)) : narrowedNotes
		const grouped = notesSorter.group(notesForTag)

		return filterNoteListItemsBySearchQuery(grouped, searchQuery)
	})()

	// The visible note rows the list actually renders (data items only). Passed to the
	// Header so select-all / deselect-all operate on the SAME search-filtered set —
	// otherwise they'd silently target search-hidden notes.
	const visibleNotes = notes.filter((note): note is NoteDataItem => note.type === "note")

	// Built before notesTags: the tags sort (by "last activity" / note count) reads this index.
	const notesForTag = (() => {
		if (!notesData || !notesTagsData) {
			return {}
		}

		const index: Record<string, TNote[]> = {}

		for (const tag of notesTagsData) {
			index[tag.uuid] = []
		}

		for (const note of unblockedNotes) {
			for (const tag of note.tags) {
				const tagNotes = index[tag.uuid]

				if (tagNotes) {
					tagNotes.push(note)
				}
			}
		}

		// #84: the virtual row reads its notes through the same index as real tags.
		index[UNTAGGED_TAG_UUID] = untaggedNotes

		return index
	})()

	const notesTags = (() => {
		if (!notesTagsData) {
			return []
		}

		const sorted = sortNoteTags(notesTagsData, tagsSortBy, notesForTag, tagDisplayName)

		// #84: virtual "Untagged" row — appended AFTER the sort so it is always at the
		// bottom regardless of the sort preference; hidden when nothing is untagged.
		return filterNoteTagsBySearchQuery(withUntaggedTag(sorted, untaggedNotes.length, t("untagged")), searchQuery)
	})()

	// Stale-selection purge against the view's own membership. narrowedNotes only holds live notes
	// whose owner is not blocked, so this one rule also drops notes that were deleted (a remote
	// delete can slip past the socket handler's synchronous prune) or whose owner became blocked. In a
	// narrowed view a note can also leave the list while still existing, and the header's bulk actions
	// must not keep counting it. Offline membership IS the ledger (un-mark a note and it goes); shared
	// membership is the participant list (remove the last participant, or be removed yourself, and it
	// goes).
	//
	// Reachable when a bulk removal fails partway — runBulk is fail-fast and deliberately keeps the
	// selection so the user can retry, but the notes it already un-marked are gone from this list.
	//
	// Null while the query holds no data, so an unloaded list never clears the selection.
	const narrowedNoteUuidsKey = notesData ? narrowedNotes.map(note => note.uuid).join(",") : null

	useEffect(() => {
		if (narrowedNoteUuidsKey === null) {
			return
		}

		const narrowedUuids = new Set(narrowedNoteUuidsKey.length > 0 ? narrowedNoteUuidsKey.split(",") : [])
		const selected = useNotesStore.getState().selectedNotes
		const kept = pruneSelection(selected, note => narrowedUuids.has(note.uuid))

		if (kept !== selected) {
			useNotesStore.getState().setSelectedNotes(kept)
		}
		// `selectedNotes` is in the deps so a selection WRITE is re-checked too, not just a membership
		// change: the native header menu snapshots its closure when it opens, so "Select all" can
		// write a row that left the view while the menu was up. The length guard makes the re-run a
		// no-op once converged, so this cannot loop.
	}, [narrowedNoteUuidsKey, selectedNoteUuidsKey])

	const renderItemNotesView = (info: ListRenderItemInfo<NoteListItem>) => {
		return (
			<Note
				info={info}
				nextNote={notes[info.index + 1]}
				prevNote={notes[info.index - 1]}
			/>
		)
	}

	const renderItemTagsView = (info: ListRenderItemInfo<NoteTag>) => {
		return (
			<Tag
				info={info}
				notesForTag={notesForTag[info.item.uuid] ?? []}
			/>
		)
	}

	const keyExtractorNotesView = (note: NoteListItem) => {
		return note.type === "header" ? note.id : note.uuid
	}

	const keyExtractorTagsView = (tag: NoteTag) => {
		return tag.uuid
	}

	const onRefresh = async () => {
		const result = await run(async () => {
			await Promise.all([
				notesQuery.refetch(),
				notesTagsQuery.refetch(),
				// In the offline view "refresh" means "make my offline copies current", not just
				// "re-check which notes are in the list". force bypasses the min-interval floor, which
				// exists to absorb app-switcher flips and would otherwise swallow a deliberate pull.
				viewMode === "offline" ? notesOffline.sync({ force: true }) : Promise.resolve()
			])
		})

		if (!result.success) {
			logger.error("notes", "notes list refresh failed", { error: result.error })
			alerts.error(result.error)
		}
	}

	useFocusEffect(
		useCallback(() => {
			useNotesStore.getState().clearSelectedNotes()
			useNotesStore.getState().clearSelectedTags()

			return () => {
				useNotesStore.getState().clearSelectedNotes()
				useNotesStore.getState().clearSelectedTags()
			}
		}, [])
	)

	// Selection-ghost purge: a per-tag delete (tag context menu → Delete) or a
	// remote delete optimistically strips the tag from notesTagsQuery but never touches
	// selectedTags, leaving a ghost that breaks the select/deselect-all toggle and lets
	// bulk ops target a tag that no longer exists. Reconcile selectedTags against the
	// authoritative (unfiltered) tag set whenever the query data changes — keyed on the
	// live tag uuids so search filtering (which only hides, not removes) doesn't prune.
	const liveTagUuidsKey = notesTagsData ? notesTagsData.map(noteTag => noteTag.uuid).join(",") : null

	useEffect(() => {
		if (liveTagUuidsKey === null) {
			return
		}

		const liveTagUuids = new Set(liveTagUuidsKey.length > 0 ? liveTagUuidsKey.split(",") : [])

		useNotesStore.getState().setSelectedTags(prev => pruneSelection(prev, selectedTag => liveTagUuids.has(selectedTag.uuid)))
	}, [liveTagUuidsKey])

	const searchActive = searchQuery.trim().length > 0

	// One empty state for every view, resolved through the same table as the title and the View menu —
	// so a new view cannot inherit another one's copy by falling through a ternary. The tags view creates
	// tags; a note-row view offers create only on `allowsCreate`, for the same reason the header's create
	// entry does: from a narrowed view the new note would not appear here, which reads as the action
	// having failed.
	const emptyComponent = () => {
		const listQuery = viewMode === "tags" ? notesTagsQuery : notesQuery

		if (listQuery.isLoadingError) {
			return (
				<LoadErrorEmpty
					title={t(viewMode === "tags" ? "note_tags_error" : "could_not_load_notes")}
					onRetry={() => {
						// Tags show note counts and a tag screen needs its tag: reload whichever list is missing.
						if (notesQuery.isLoadingError) {
							void notesQuery.refetch()
						}

						if (notesTagsQuery.isLoadingError) {
							void notesTagsQuery.refetch()
						}
					}}
				/>
			)
		}

		if (searchActive) {
			return (
				<NoResultsEmpty />
			)
		}

		const descriptor = NOTES_VIEW_MODES[viewMode]

		return (
			<ListEmpty
				icon={descriptor.empty.icon}
				title={t(descriptor.empty.titleKey)}
				description={t(descriptor.empty.descriptionKey)}
				action={
					viewMode === "tags" ? (
						<Button
							onPress={() => {
								void createTagFlow({ t })
							}}
							requiresOnline
						>
							{t("create_tag")}
						</Button>
					) : descriptor.allowsCreate ? (
						<Button
							onPress={() => {
								// #84: a note created from the virtual screen must not be tag-attached.
								void createNoteFlow({ t, tag: isUntaggedScreen ? null : tag })
							}}
							requiresOnline
						>
							{t("create_note")}
						</Button>
					) : undefined
				}
			/>
		)
	}

	return (
		<Fragment>
			<Header
				setSearchQuery={setSearchQuery}
				visibleNotes={visibleNotes}
				// Select-all takes these: the untagged row is no tag the server knows.
				visibleTags={notesTags.filter(noteTag => !isUntaggedTagUuid(noteTag.uuid))}
			/>
			<SafeAreaView edges={["left", "right"]}>
				<LazyWrapper>
					{viewMode !== "tags" ? (
						<VirtualList
							className="flex-1"
							contentContainerClassName={TAB_LIST_CONTENT_CLASS}
							keyExtractor={keyExtractorNotesView}
							data={notes}
							renderItem={renderItemNotesView}
							// `awaitsUser`: the shared view cannot classify anything until the signed-in user's
							// id resolves, and an empty list under "No shared notes" is a wrong answer rather
							// than a slow one.
							loading={notesQuery.status === "pending" || awaitsUser}
							requiresOnline={true}
							onRefresh={onRefresh}
							emptyComponent={emptyComponent}
						/>
					) : (
						<VirtualList
							className="flex-1"
							contentContainerClassName={TAB_LIST_CONTENT_CLASS}
							keyExtractor={keyExtractorTagsView}
							data={notesTags}
							loading={notesTagsQuery.status === "pending"}
							renderItem={renderItemTagsView}
							requiresOnline={true}
							onRefresh={onRefresh}
							emptyComponent={emptyComponent}
						/>
					)}
				</LazyWrapper>
			</SafeAreaView>
		</Fragment>
	)
}

export default Notes
