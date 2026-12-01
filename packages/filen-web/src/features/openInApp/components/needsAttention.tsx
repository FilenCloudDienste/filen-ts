import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useLocation } from "@tanstack/react-router"
import type { DesktopOpenAttentionKind, DesktopPlatform } from "@filen/shared/desktop"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { MoveTargetDialog } from "@/features/drive/components/moveTargetDialog"
import { desktopPlatform } from "@/lib/desktop"
import { type AnyNamespaceKey, type NamespaceKey } from "@/lib/i18n"
import {
	discardAttention,
	NEEDS_ATTENTION_ID,
	retryAttention,
	showAttention,
	uploadAttentionTo,
	useOpenAttention
} from "@/features/openInApp/lib/openInAppStore"

type TransfersKey = NamespaceKey<"transfers">

const KIND_KEYS = {
	fileGone: "transfersAttentionFileGone",
	parentGone: "transfersAttentionParentGone",
	storageFull: "transfersAttentionStorageFull",
	refused: "transfersAttentionRefused",
	unreadable: "transfersAttentionUnreadable",
	copyMissing: "transfersAttentionCopyMissing",
	editedCopy: "transfersAttentionEditedCopy",
	savedAsVersion: "transfersAttentionSavedAsVersion"
} as const satisfies Record<DesktopOpenAttentionKind, AnyNamespaceKey<"transfers">>

// Already in Filen, or no copy left to act on: the notice only goes.
function saved(kind: DesktopOpenAttentionKind): boolean {
	return kind === "editedCopy" || kind === "savedAsVersion" || kind === "copyMissing"
}

function showKey(platform: DesktopPlatform | undefined): TransfersKey {
	switch (platform) {
		case "darwin":
			return "transfersAttentionShowFinder"
		case "win32":
			return "transfersAttentionShowExplorer"
		default:
			return "transfersAttentionShowFiles"
	}
}

// The transfers screen's first section in the desktop app: edits of files opened in their default app that could not
// be saved as they were, newest first, each with what can be done about it. Nothing while the list is empty.
export function NeedsAttention() {
	const { t } = useTranslation(["transfers", "common"])
	const entries = useOpenAttention()
	const hash = useLocation({ select: location => location.hash })
	const sectionRef = useRef<HTMLElement | null>(null)
	const [uploadId, setUploadId] = useState<string | null>(null)
	const [discardId, setDiscardId] = useState<string | null>(null)
	// Re-resolved every render: an entry main dropped meanwhile closes its picker or confirm, and neither opens again
	// on its own should main list the same id later.
	const uploadTarget = uploadId === null ? undefined : entries.find(entry => entry.id === uploadId)
	const discardTarget = discardId === null ? undefined : entries.find(entry => entry.id === discardId)
	const shown = entries.length > 0

	if (uploadId !== null && uploadTarget === undefined) {
		setUploadId(null)
	}

	if (discardId !== null && discardTarget === undefined) {
		setDiscardId(null)
	}

	// A notification's click lands here (#needs-attention): the section comes into view once it has entries.
	useEffect(() => {
		if (shown && hash === NEEDS_ATTENTION_ID) {
			sectionRef.current?.scrollIntoView({ block: "nearest" })
		}
	}, [shown, hash])

	if (!shown) {
		return null
	}

	return (
		<section
			ref={sectionRef}
			id={NEEDS_ATTENTION_ID}
			aria-labelledby={`${NEEDS_ATTENTION_ID}-title`}
			className="max-h-[40%] shrink-0 overflow-y-auto px-2"
		>
			<h2
				id={`${NEEDS_ATTENTION_ID}-title`}
				className="px-3 pt-4 pb-1 text-xs font-medium text-muted-foreground"
			>
				{t("transfersNeedsAttention")}
			</h2>
			<ul className="flex flex-col gap-0.5">
				{entries.map(entry => (
					<li
						key={entry.id}
						className="flex flex-col gap-2 rounded-md px-3 py-2 sm:flex-row sm:items-center sm:gap-4"
					>
						<p className="min-w-0 flex-1 text-sm break-words">
							{t(KIND_KEYS[entry.kind], { name: entry.name, copyName: entry.copyName ?? "" })}
						</p>
						<div className="flex shrink-0 flex-wrap items-center gap-1.5">
							{saved(entry.kind) ? null : (
								<Button
									variant="outline"
									size="sm"
									onClick={() => {
										setUploadId(entry.id)
									}}
								>
									{t("transfersAttentionUploadTo")}
								</Button>
							)}
							{entry.kind === "copyMissing" ? null : (
								<Button
									variant="outline"
									size="sm"
									onClick={() => {
										void showAttention(entry.id)
									}}
								>
									{t(showKey(desktopPlatform()))}
								</Button>
							)}
							{entry.kind === "storageFull" || entry.kind === "refused" ? (
								<Button
									variant="outline"
									size="sm"
									onClick={() => {
										void retryAttention(entry.id)
									}}
								>
									{t("transfersAttentionRetry")}
								</Button>
							) : null}
							{saved(entry.kind) ? (
								<Button
									variant="ghost"
									size="sm"
									onClick={() => {
										void discardAttention(entry.id)
									}}
								>
									{t("transfersAttentionDismiss")}
								</Button>
							) : (
								<Button
									variant="ghost"
									size="sm"
									onClick={() => {
										setDiscardId(entry.id)
									}}
								>
									{t("transfersAttentionDiscard")}
								</Button>
							)}
						</div>
					</li>
				))}
			</ul>
			{uploadTarget === undefined ? null : (
				<MoveTargetDialog
					items={[]}
					mode="pick"
					startsWork
					pickLabels={{
						title: t("transfersAttentionUploadTitle", { name: uploadTarget.name }),
						confirm: t("transfersAttentionUploadConfirm")
					}}
					onPick={destination => {
						void uploadAttentionTo(uploadTarget.id, destination)
					}}
					onClose={() => {
						setUploadId(null)
					}}
				/>
			)}
			<ConfirmDialog
				open={discardTarget !== undefined}
				pending={false}
				title={t("transfersAttentionDiscardTitle")}
				body={t("transfersAttentionDiscardBody", { name: discardTarget?.name ?? "" })}
				confirmLabel={t("transfersAttentionDiscard")}
				cancelLabel={t("common:cancel")}
				destructive
				onOpenChange={open => {
					if (!open) {
						setDiscardId(null)
					}
				}}
				onConfirm={() => {
					if (discardTarget !== undefined) {
						void discardAttention(discardTarget.id)
					}

					setDiscardId(null)
				}}
			/>
		</section>
	)
}
