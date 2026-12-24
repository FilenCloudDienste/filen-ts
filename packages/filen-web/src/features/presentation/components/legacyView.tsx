import { useContext, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { FileClockIcon } from "lucide-react"
import type { Format } from "@filen/office/core/presentation"
import type { PresentationSessionApi } from "@filen/office/dom/presentation"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { pendingGuardedOpenChange } from "@/components/dialogs/dismissal.logic"
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import type { DriveItem } from "@/features/drive/lib/item"
import {
	LegacySaveKeyContext,
	legacyExtension,
	legacySaveChoice,
	saveLegacyDeck,
	type LegacySaveChoice
} from "@/features/presentation/lib/legacySave"
import { saveConvertedCopy, showSavedCopy, useSavedCopy, type PresentationTarget } from "@/features/presentation/lib/presentationConvert"
import { refuseOffline } from "@/lib/refuseOffline"
import { useLatestRef } from "@/lib/useLatestRef"

// The read-only face of a PowerPoint 97–2003 deck (.ppt, .pps, .pot): the presentation viewer shows it as it shows any
// deck (the worker converted it to a pptx it reads), with this bar under the command bar saying it is the legacy
// binary format and is viewed only. No edit control is offered for it (the viewer opens it view-only, and the format
// is never editable: isEditablePresentationExtension). Where a copy may be saved beside the file, the bar offers Save as
// .pptx and Save as .odp (not for a deck opened with its password: an OpenDocument copy could not keep it): the worker
// writes a fresh package (a .pptx sealed with the deck's password when it has one) to a port, the copy is uploaded next
// to the file (the docx Save as path) and opened. No 97–2003 writer exists, so the first Save as .pptx of a session
// asks whether the original stays beside the new file or is replaced by it (moved to the Trash once the new file is
// uploaded and opened); the answer holds for the rest of the session (lib/legacySave.ts). A copy that holds something
// differently is listed in a dialog that stays until it is closed, with the copy opened from there only; a pending
// replace happens only from its Open the copy, any other close keeps the original. The dialog is also where the File
// menu's Save a copy of a deck viewed only (Strict, signed, protected from changes) tells what it saved: every deck
// surface mounts it.

// A copy may be saved beside the deck: its drive file and session, and where the copy opens.
export interface LegacySaveCopy {
	readonly item: DriveItem
	readonly session: PresentationSessionApi
	readonly encrypted: boolean
	readonly onOpenFile?: ((item: DriveItem) => void) | undefined
}

// What a copy saved from `session`'s deck holds differently, until it is closed (or the copy opened from it).
function SavedCopyDialog({ session }: { session: PresentationSessionApi | undefined }) {
	const { t } = useTranslation(["preview", "common"])
	const saved = useSavedCopy(session)
	// The last copy shown keeps its words through the exit animation; dropped once that ends.
	const [last, setLast] = useState(saved)

	if (saved !== null && saved !== last) setLast(saved)

	const view = saved ?? last
	const replacing = view?.replace !== undefined
	// A copy that replaces the deck: Open the copy opens it and lets the original go; any other close keeps both.
	const close = (openCopy: boolean): void => {
		// Already closing: a late press on the fading dialog does nothing.
		if (saved === null) return

		showSavedCopy(null)

		if (openCopy) {
			saved.open?.(saved.item)
			saved.replace?.()

			return
		}

		saved.keepOriginal?.()
	}

	return (
		<AlertDialog
			open={saved !== null}
			onOpenChange={open => {
				if (!open) close(false)
			}}
			onOpenChangeComplete={open => {
				if (!open) setLast(null)
			}}
		>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>{view === null ? "" : t("previewPptxSavedAsPptx", { name: view.name })}</AlertDialogTitle>
					<AlertDialogDescription>
						{[
							t(
								view !== null && view.differently.length > 0
									? "previewPptxSavedDifferently"
									: "previewPptxConvertSavedWhole"
							),
							...(view?.protected === true ? [t("previewPptxSaveAsPptxPassword")] : [])
						].join(" ")}
					</AlertDialogDescription>
				</AlertDialogHeader>
				{view === null || view.differently.length === 0 ? null : (
					<ul className="flex max-h-[50dvh] list-disc flex-col gap-1 overflow-y-auto ps-5 text-sm">
						{view.differently.map(line => (
							<li
								key={line}
								className="break-words"
							>
								{line}
							</li>
						))}
					</ul>
				)}
				{replacing ? <p className="text-sm text-muted-foreground">{t("previewPptxSavedReplaceChoice")}</p> : null}
				<AlertDialogFooter>
					<AlertDialogCancel autoFocus={view?.open === undefined}>
						{t(replacing ? "previewPptxKeepOriginal" : "common:close")}
					</AlertDialogCancel>
					{view?.open === undefined ? null : (
						<AlertDialogAction
							autoFocus
							onClick={() => {
								close(true)
							}}
						>
							{t("previewPptxOpenCopy")}
						</AlertDialogAction>
					)}
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	)
}

// The first save's question: the deck in its legacy format (`from`) cannot be written, so it is saved as `to`, kept
// beside the original or replacing it (`canReplace`: only where the new file opens in its place). Cancel leaves both
// untouched and asks again next time.
function LegacySaveDialog({
	open,
	pending,
	from,
	to,
	encrypted,
	canReplace,
	onOpenChange,
	onChoose
}: {
	open: boolean
	pending: boolean
	from: string
	to: string
	encrypted: boolean
	canReplace: boolean
	onOpenChange: (open: boolean) => void
	onChoose: (choice: LegacySaveChoice) => void
}) {
	const { t } = useTranslation(["preview", "common"])
	// The button the running save came from, which shows its spinner.
	const [chosen, setChosen] = useState<LegacySaveChoice>("keep")
	const choose = (choice: LegacySaveChoice): void => {
		if (pending) return

		setChosen(choice)
		onChoose(choice)
	}

	return (
		<AlertDialog
			open={open}
			onOpenChange={pendingGuardedOpenChange(pending, onOpenChange)}
		>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>{t("previewPptxLegacySaveTitle")}</AlertDialogTitle>
					<AlertDialogDescription>
						{[
							t("previewPptxLegacySaveBody", { from, to }),
							t(canReplace ? "previewPptxLegacySaveChoices" : "previewPptxLegacySaveKeepOnly", { from, to }),
							...(encrypted ? [t("previewPptxSaveAsPptxPassword")] : [])
						].join(" ")}
					</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel disabled={pending}>{t("common:cancel")}</AlertDialogCancel>
					{canReplace ? (
						<AlertDialogAction
							variant="outline"
							disabled={pending}
							onClick={() => {
								choose("replace")
							}}
						>
							{pending && chosen === "replace" && <Spinner data-icon="inline-start" />}
							{t("previewPptxLegacySaveReplace", { from, to })}
						</AlertDialogAction>
					) : null}
					<AlertDialogAction
						autoFocus
						disabled={pending}
						onClick={() => {
							choose("keep")
						}}
					>
						{pending && chosen === "keep" && <Spinner data-icon="inline-start" />}
						{t("previewPptxLegacySaveKeep", { to })}
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	)
}

// `copyExtension`: the extension the Save as .pptx copy is saved under when it is not .pptx (OpenInfo.pptxCopyExtension).
export function LegacyPresentationBar({
	format,
	copyExtension,
	saveCopy
}: {
	format: Format | undefined
	copyExtension?: "pptm" | undefined
	saveCopy?: LegacySaveCopy | undefined
}) {
	const { t } = useTranslation(["preview", "common"])
	const [asked, setAsked] = useState<PresentationTarget | null>(null)
	const [saving, setSaving] = useState(false)
	// The confirm dialog keeps its words while it closes.
	const [shown, setShown] = useState<PresentationTarget>("pptx")
	const dialog = <SavedCopyDialog session={saveCopy?.session} />
	const save = (run: () => Promise<unknown>): void => {
		// Again: the connection may have dropped while the question was open.
		if (refuseOffline()) {
			setAsked(null)

			return
		}

		setSaving(true)
		void run().finally(() => {
			setSaving(false)
			setAsked(null)
		})
	}
	const ask = (target: PresentationTarget): void => {
		if (refuseOffline()) return

		const remembered = saveCopy === undefined || target !== "pptx" ? undefined : legacySaveChoice(saveCopy.session)

		// The session's first save answered the question for the rest of it.
		if (saveCopy !== undefined && remembered !== undefined) {
			save(() => saveLegacyDeck(saveCopy, remembered))

			return
		}

		setShown(target)
		setAsked(target)
	}
	// The host's save key is Save as .pptx here, once: not while a question is open or a save runs.
	const saveFromKey = useLatestRef((): void => {
		if (asked !== null || saving) return

		ask("pptx")
	})
	const saveKeyRef = useContext(LegacySaveKeyContext)
	const keyed = format === "ppt" && saveCopy !== undefined

	useEffect(() => {
		if (saveKeyRef === null || !keyed) return

		const run = (): void => {
			saveFromKey.current()
		}

		saveKeyRef.current = run

		return () => {
			if (saveKeyRef.current === run) saveKeyRef.current = null
		}
	}, [saveKeyRef, keyed, saveFromKey])

	if (format !== "ppt") return saveCopy === undefined ? null : dialog

	const pptm = copyExtension === "pptm"

	return (
		<div
			data-legacy-presentation
			className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
		>
			<FileClockIcon
				aria-hidden
				className="size-3.5 shrink-0"
			/>
			<p
				role="status"
				aria-label={t("previewPptxLegacyLabel")}
				className="min-w-0 flex-1 basis-40 break-words"
			>
				{t(saveCopy === undefined ? "previewPptxLegacyViewOnly" : "previewPptxLegacyViewOnlySaveAs")}
			</p>
			{saveCopy === undefined ? null : (
				<>
					<div className="flex shrink-0 gap-2">
						<Button
							variant="outline"
							size="xs"
							disabled={saving}
							onClick={() => {
								ask("pptx")
							}}
						>
							{t(pptm ? "previewPptxSaveAsPptm" : "previewPptxSaveAsPptx")}
						</Button>
						{/* An OpenDocument copy could not keep the deck's password. */}
						{saveCopy.encrypted ? null : (
							<Button
								variant="outline"
								size="xs"
								disabled={saving}
								onClick={() => {
									ask("odp")
								}}
							>
								{t("previewPptxConvertSaveAsOdp")}
							</Button>
						)}
					</div>
					<LegacySaveDialog
						open={asked !== null && shown === "pptx"}
						pending={saving}
						from={legacyExtension(saveCopy.item)}
						to={pptm ? "pptm" : "pptx"}
						encrypted={saveCopy.encrypted}
						canReplace={saveCopy.onOpenFile !== undefined}
						onOpenChange={open => {
							if (!open) setAsked(null)
						}}
						onChoose={choice => {
							save(() => saveLegacyDeck(saveCopy, choice))
						}}
					/>
					<ConfirmDialog
						open={asked !== null && shown === "odp"}
						pending={saving}
						title={t("previewPptxConvertSaveAsOdpTitle")}
						body={t("previewPptxConvertSaveAsOdpBody")}
						confirmLabel={t("previewPptxConvertSaveAsOdp")}
						cancelLabel={t("common:cancel")}
						onOpenChange={open => {
							if (!open) setAsked(null)
						}}
						onConfirm={() => {
							save(() => saveConvertedCopy(saveCopy, "odp"))
						}}
					/>
					{dialog}
				</>
			)}
		</div>
	)
}
