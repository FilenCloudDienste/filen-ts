import { ActivityIndicator } from "react-native"
import useDismissStack from "@/hooks/useDismissStack"
import { router } from "@/lib/router"
import View from "@/components/ui/view"
import { ScreenBody } from "@/components/ui/safeAreaView"
import ListEmpty, { LoadErrorEmpty } from "@/components/ui/listEmpty"
import SettingsHeader from "@/components/ui/settingsHeader"
import { Fragment, useRef, useState } from "react"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import { run } from "@filen/shared"
import VirtualList from "@/components/ui/virtualList"
import { formatRelativeTime } from "@/lib/time"
import useNowMinute from "@/hooks/useNowMinute"
import alerts from "@/lib/alerts"
import { UserEventResult_Tags, type UserEvent, type UserEventResult } from "@filen/sdk-rs"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import ListRow from "@/components/ui/listRow"
import useEventsQuery, { fetchData, eventsQueryGet, eventsQueryUpdate } from "@/features/events/queries/useEvents.query"
import { eventKindToReadable } from "@/features/events/eventDetails"
import { serializeRouteParam } from "@/lib/serializer"
import { onlineManager } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import logger from "@/lib/logger"

const ON_END_REACHED_THRESHOLD = 0.5

/**
 * Pure pagination helper. Given the set of already-loaded Ok event ids and the
 * raw next page from the server, returns only the new Ok items (unknown-key Err
 * entries are discarded — they have no id, cannot be deduped, and must not be
 * persisted) plus a flag indicating that pagination should terminate.
 *
 * Termination fires when the page delivers zero new decryptable events, which
 * covers: an empty page, an all-Err page, and a page where all Ok ids were
 * already seen (full dedup). This prevents Err-only pages from causing an
 * infinite refetch loop.
 */
export function computeNextPage(existingOkIds: Set<bigint>, next: UserEventResult[]): { newOk: UserEventResult[]; terminate: boolean } {
	const newOk = next.filter(e => e.tag === UserEventResult_Tags.Ok && !existingOkIds.has(e.inner[0].id))

	return { newOk, terminate: newOk.length === 0 }
}

// The cursor of the next older page. The cached list is not kept in order and may hold undecryptable entries.
function oldestOkTimestamp(events: UserEventResult[]): bigint | null {
	let oldest: bigint | null = null

	for (const event of events) {
		if (event.tag === UserEventResult_Tags.Ok && (oldest === null || event.inner[0].timestamp < oldest)) {
			oldest = event.inner[0].timestamp
		}
	}

	return oldest
}

/**
 * Appends the next older page to the cached list. Returns the cursor it read from when nothing older is left, null
 * otherwise.
 *
 * A first-page refresh landing meanwhile replaces that list. The page then neither continues the new list nor marks
 * its end, so the page that does is read instead (once), in the same call: the list only asks again after its data
 * changed or it was scrolled away from the end and back.
 */
async function loadOlderEvents(): Promise<bigint | null> {
	let cursor = oldestOkTimestamp(eventsQueryGet() ?? [])

	for (let attempt = 0; attempt < 2 && cursor !== null; attempt++) {
		const next = await fetchData({ timestamp: cursor })
		const cached = eventsQueryGet() ?? []
		const oldest = oldestOkTimestamp(cached)

		if (oldest !== cursor) {
			cursor = oldest

			continue
		}

		const existingOkIds = new Set<bigint>()

		for (const event of cached) {
			if (event.tag === UserEventResult_Tags.Ok) {
				existingOkIds.add(event.inner[0].id)
			}
		}

		const { newOk, terminate } = computeNextPage(existingOkIds, next)

		if (terminate) {
			if (next.length > 0) {
				logger.warn("events", "pagination page had no new decryptable events — terminating", {
					pageSize: next.length,
					errCount: next.filter(e => e.tag !== UserEventResult_Tags.Ok).length,
					existingOkCount: existingOkIds.size
				})
			}

			return cursor
		}

		// Only persist Ok items — Err entries have no stable id, cannot
		// be deduped, and would cause unbounded cache growth.
		eventsQueryUpdate({
			updater: prev => [...prev, ...newOk]
		})

		return null
	}

	return null
}

const Event = ({ event }: { event: UserEvent }) => {
	const { t } = useTranslation()
	const now = useNowMinute()

	return (
		<ListRow
			separator={true}
			title={eventKindToReadable(event.kind)}
			subtitle={formatRelativeTime(Number(event.timestamp), t, now)}
			onPress={() => {
				router.push({
					pathname: "/eventInfo",
					params: {
						event: serializeRouteParam(event)
					}
				})
			}}
		/>
	)
}

const Events = () => {
	const textMutedForeground = useResolveClassNames("text-muted-foreground")
	const insets = useSafeAreaInsets()

	const eventsQuery = useEventsQuery()
	const [loadingMore, setLoadingMore] = useState<boolean>(false)
	// The oldest event's time at which the history ended, rather than a flag: a refresh replaces the list with the
	// newest page, whose own older pages are then still to be read.
	const [endedAt, setEndedAt] = useState<bigint | null>(null)
	const inflightRef = useRef<boolean>(false)
	const dismiss = useDismissStack()
	const { t } = useTranslation()

	// Read the DATA, not the last fetch's verdict (#103): an offline refetch fails and flips
	// `status` to "error" while keeping it.
	const events =
		eventsQuery.data
			? eventsQuery.data
					.filter(event => event.tag === UserEventResult_Tags.Ok)
					.sort((a, b) => Number(b.inner[0].timestamp) - Number(a.inner[0].timestamp))
			: []
	const oldest = events.at(-1)

	// When the first page came back but every result was undecryptable, show a
	// distinct subtitle so the user knows events exist but couldn't be read —
	// rather than the misleading "No events" empty state.
	const firstPageErrCount =
		eventsQuery.data && events.length === 0
			? eventsQuery.data.filter(e => e.tag === UserEventResult_Tags.Err).length
			: 0

	return (
		<Fragment>
			<SettingsHeader
				title={t("events")}
				icon="close"
				onDismiss={dismiss}
			/>
			<ScreenBody>
				<VirtualList
					data={events}
					loading={eventsQuery.status === "pending"}
					contentContainerStyle={{
						paddingBottom: insets.bottom
					}}
					requiresOnline={true}
					onRefresh={async () => {
						const result = await run(async () => {
							setEndedAt(null)

							return await eventsQuery.refetch()
						})

						if (!result.success) {
							logger.error("events", "pull-to-refresh failed", { error: result.error })
							alerts.error(result.error)
						}
					}}
					onEndReached={async () => {
						if (inflightRef.current || !oldest || oldest.inner[0].timestamp === endedAt) {
							return
						}

						// Pagination calls fetchData → authedSdkClient.getUserEvents
						// outside TanStack, so offline it would throw a network
						// error and the existing alerts.error result handler would
						// banner. Return silently; paging has not ended, so once
						// connectivity returns, scrolling triggers the next page.
						if (!onlineManager.isOnline()) {
							return
						}

						const result = await run(async defer => {
							inflightRef.current = true

							defer(() => {
								inflightRef.current = false
							})

							setLoadingMore(true)

							defer(() => {
								setLoadingMore(false)
							})

							const end = await loadOlderEvents()

							if (end !== null) {
								setEndedAt(end)
							}
						})

						if (!result.success) {
							logger.error("events", "pagination fetch failed", { timestamp: oldest.inner[0].timestamp.toString(), error: result.error })
							alerts.error(result.error)
						}
					}}
					onEndReachedThreshold={ON_END_REACHED_THRESHOLD}
					emptyComponent={() =>
						eventsQuery.isLoadingError ? (
							<LoadErrorEmpty
								title={t("could_not_load_events")}
								onRetry={() => void eventsQuery.refetch()}
							/>
						) : (
							<ListEmpty
								icon="list-outline"
								title={t("no_events")}
								description={
									firstPageErrCount > 0 ? t("events_undecryptable", { count: firstPageErrCount }) : t("no_events_description")
								}
							/>
						)
					}
					footerComponent={() => {
						if (!loadingMore) {
							return null
						}

						return (
							<View className="py-4 items-center bg-transparent">
								<ActivityIndicator
									size="small"
									color={textMutedForeground.color as string}
								/>
							</View>
						)
					}}
					renderItem={({ item: event }) => {
						return <Event event={event.inner[0]} />
					}}
					keyExtractor={event => event.inner[0].id.toString()}
				/>
			</ScreenBody>
		</Fragment>
	)
}

export default Events
