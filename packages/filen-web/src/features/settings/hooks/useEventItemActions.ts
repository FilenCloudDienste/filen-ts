import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useNavigate } from "@tanstack/react-router"
import { toast } from "sonner"
import { sdkApi } from "@/lib/sdk/client"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { refuseOffline } from "@/lib/refuseOffline"
import { defaultRevealDeps } from "@/features/drive/lib/reveal"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import type { EventItemRef } from "@/features/settings/lib/eventModel"
import {
	itemDestination,
	locationDestination,
	lookupEventItem,
	type EventDriveDestination,
	type EventItemLookupDeps
} from "@/features/settings/lib/eventItemActions"

// The SDK lookups an event's item and File Explorer's commands (desktop, Windows) resolve through.
export const eventItemLookupDeps: EventItemLookupDeps = {
	getFile: uuid => sdkApi.getFile(uuid),
	getFileByStableUuid: stableUuid => sdkApi.getFileByStableUuid(stableUuid),
	getDirectory: uuid => sdkApi.getDirectory(uuid)
}

export type EventItemStatus = "idle" | "pending" | "gone"

// Show in Cloud Drive and Open location, each looked up on click. Leaving for the drive closes the dialog with
// the settings route; a lookup that finds nothing marks the item gone instead. Offline, neither looks anything up.
// Closing the view first drops the action: a late answer neither navigates nor toasts.
export function useEventItemActions({ item, rootUuid }: { item: EventItemRef | undefined; rootUuid: string | undefined }) {
	const { t } = useTranslation("events")
	const navigate = useNavigate()
	const [itemStatus, setItemStatus] = useState<EventItemStatus>("idle")
	const [locationPending, setLocationPending] = useState(false)
	const mounted = useRef(false)

	useEffect(() => {
		mounted.current = true

		return () => {
			mounted.current = false
		}
	}, [])

	// A call, not a read of the ref: TypeScript keeps a ref's narrowing across an await.
	function closed(): boolean {
		return !mounted.current
	}

	function go(destination: EventDriveDestination): void {
		switch (destination.type) {
			case "listing":
				if (destination.reveal !== undefined) {
					useDriveStore
						.getState()
						.requestReveal({ uuid: destination.reveal, variant: "drive", splat: destination.target.params._splat })
				}

				void navigate(destination.target)
				break

			case "trash":
				useDriveStore.getState().requestReveal({ uuid: destination.reveal, variant: "trash", splat: "" })
				void navigate({ to: "/trash" })
				break

			case "error":
				toast.error(errorLabel(destination.dto))
				break

			case "gone":
				toast.error(t("eventsItemGone"))
				break
		}
	}

	async function showInDrive(): Promise<void> {
		if (item === undefined || itemStatus !== "idle" || refuseOffline()) {
			return
		}

		setItemStatus("pending")

		try {
			const found = await lookupEventItem(item, eventItemLookupDeps)

			if (closed()) {
				return
			}

			if (found === null) {
				setItemStatus("gone")

				return
			}

			const destination = await itemDestination(found, defaultRevealDeps)

			if (closed()) {
				return
			}

			go(destination)
		} catch (e) {
			if (closed()) {
				return
			}

			toast.error(errorLabel(e))
		}

		setItemStatus(status => (status === "pending" ? "idle" : status))
	}

	async function openLocation(uuid: string): Promise<void> {
		if (locationPending || refuseOffline()) {
			return
		}

		setLocationPending(true)

		try {
			const destination = await locationDestination(uuid, rootUuid, eventItemLookupDeps, defaultRevealDeps)

			if (closed()) {
				return
			}

			go(destination)
		} catch (e) {
			if (closed()) {
				return
			}

			toast.error(errorLabel(e))
		}

		setLocationPending(false)
	}

	return { itemStatus, locationPending, showInDrive, openLocation }
}
