import { useState } from "react"
import { useTranslation } from "react-i18next"
import { useRouter } from "@tanstack/react-router"
import { toast } from "sonner"
import {
	type DesktopSyncHold,
	type DesktopSyncInfoNotice,
	type DesktopSyncNotice,
	type DesktopSyncRootProblem,
	SYNC_NOTICE_KEY
} from "@filen/shared/desktop"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { log } from "@/lib/log"
import { forgetLastOpened } from "@/features/shell/lib/lastOpened"
import { pairIdFromPath } from "@/features/sync/lib/route"
import { syncApi } from "@/features/sync/lib/syncStore"
import { runSyncAction } from "@/features/sync/lib/syncActions"
import { ROOT_PROBLEM_KEY } from "@/features/sync/lib/syncErrors.logic"
import { HOLD_KEY, INFO_NOTICE_KEY } from "@/features/sync/lib/syncStatus.logic"
import { DesktopCallout } from "@/features/desktop/components/desktopCallout"

function DismissButton({ label, onDismiss }: { label: string; onDismiss: () => Promise<void> }) {
	return (
		<Button
			variant="outline"
			size="xs"
			onClick={() => {
				onDismiss().catch((error: unknown) => {
					log.warn("sync", "notice could not be dismissed", error)
				})
			}}
		>
			{label}
		</Button>
	)
}

// Why the engine refused a pair, told until dismissed; dismissing it removes the pair and lands on the Sync index, since
// the pair's own page is gone.
export function NoticeBanner({
	pairId,
	notices,
	rootProblem
}: {
	pairId: string
	notices: readonly DesktopSyncNotice[]
	rootProblem: DesktopSyncRootProblem | null
}) {
	const { t } = useTranslation("sync")
	const router = useRouter()
	const [pending, setPending] = useState(false)

	if (notices.length === 0) {
		return null
	}

	async function remove(notice: DesktopSyncNotice): Promise<void> {
		setPending(true)

		try {
			await syncApi().dismissNotice(pairId, notice)
		} catch (error) {
			log.warn("sync", "refused pair could not be removed", error)
			toast.error(t("errorUnknown"))
			setPending(false)

			return
		}

		setPending(false)
		// The overview may still list the pair when the index decides where to go.
		forgetLastOpened("sync", pairId)

		// The overview can take this banner away before the answer. Nothing blocks the page meanwhile, so the user may
		// have moved on.
		if (pairIdFromPath(router.state.location.pathname) === pairId) {
			void router.navigate({ to: "/sync" })
		}
	}

	return (
		<div className="flex flex-col gap-2">
			{notices.map(notice => (
				<DesktopCallout
					key={notice}
					tone="info"
					action={
						<Button
							variant="outline"
							size="xs"
							disabled={pending}
							onClick={() => {
								void remove(notice)
							}}
						>
							{pending ? <Spinner data-icon="inline-start" /> : null}
							{t("noticeRemove")}
						</Button>
					}
				>
					{t(SYNC_NOTICE_KEY[notice])}
					{notice === "refusedLocalRoot" && rootProblem !== null ? ` ${t(ROOT_PROBLEM_KEY[rootProblem])}` : null}
				</DesktopCallout>
			))}
		</div>
	)
}

// What the pair is told once, until dismissed for good.
export function InfoNotices({ pairId, notices }: { pairId: string; notices: readonly DesktopSyncInfoNotice[] }) {
	const { t } = useTranslation("sync")

	return notices.map(notice => (
		<DesktopCallout
			key={notice}
			tone="info"
			action={
				<DismissButton
					label={t("syncNoticeDismiss")}
					onDismiss={() => syncApi().dismissInfo(pairId, notice)}
				/>
			}
		>
			{t(INFO_NOTICE_KEY[notice])}
		</DesktopCallout>
	))
}

// Why a pair moved from the previous app waits for the user, with what it offers: a whole-drive pair starts on
// request, the others are tried again.
export function HoldBanner({ pairId, holds }: { pairId: string; holds: readonly DesktopSyncHold[] }) {
	const { t } = useTranslation("sync")
	const [pending, setPending] = useState(false)

	async function act(action: "retry" | "startAnyway"): Promise<void> {
		setPending(true)
		await runSyncAction(() => syncApi().holdAction(pairId, action))
		setPending(false)
	}

	return holds.map(hold => (
		<DesktopCallout
			key={hold}
			tone="warning"
			action={
				<Button
					variant="outline"
					size="xs"
					disabled={pending}
					onClick={() => {
						void act(hold === "driveRoot" ? "startAnyway" : "retry")
					}}
				>
					{pending ? <Spinner data-icon="inline-start" /> : null}
					{t(hold === "driveRoot" ? "holdStartAnyway" : "holdRetry")}
				</Button>
			}
		>
			{t(HOLD_KEY[hold])}
		</DesktopCallout>
	))
}
