import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import type { SheetExternalLink, SheetFileKind, SheetRefusal } from "@filen/office/core/sheet"
import type { SheetGridState } from "@filen/office/react/sheet"
import { cn } from "@filen/shared"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import { refusalKey } from "@/features/spreadsheet/lib/sheetMessages.logic"
import type { PreviewKey } from "@/lib/i18n"

// Excel's Data ▸ Edit Links (Calc's Edit ▸ Links to External Files): the workbook's links to other files, where each
// points, whether the file keeps values of it and how many formulas read it, and Break Link. A linked file is never
// opened or fetched: formulas reading one calculate from the values this file keeps, so there is no Update Values.

export interface SheetExternalLinksOptions {
	grid: SheetGridState
	kind: SheetFileKind
	canEdit: boolean
	// A text file (csv, tsv): it links to nothing.
	text: boolean
}

// The kinds whose links the session reads (OOXML externalLink parts): an OpenDocument or legacy workbook's links are not
// read, and an empty list would say it links to nothing.
const LINKED_KINDS: ReadonlySet<SheetFileKind> = new Set(["xlsx", "xlsm", "xltx", "xltm"])

const KIND_KEYS = {
	workbook: "previewSheetLinksTypeWorkbook",
	dde: "previewSheetLinksTypeDde",
	ole: "previewSheetLinksTypeOle",
	unknown: "previewSheetLinksTypeUnknown"
} as const satisfies Record<SheetExternalLink["kind"], PreviewKey>

function statusKey(link: SheetExternalLink): PreviewKey {
	if (link.kind === "dde" || link.kind === "ole") return "previewSheetLinksStatusNotUpdated"
	if (link.kind === "unknown") return "previewSheetLinksStatusUnreadable"

	return link.values ? "previewSheetLinksStatusSaved" : "previewSheetLinksStatusNoValues"
}

// A refused Break Link's toast: locked formula cells, a sheet not read, a link gone, or another refusal.
export function breakLinkRefusalKey(refusal: SheetRefusal, kind: SheetFileKind): PreviewKey {
	if (refusal.reason === "protectedSheet") return "previewSheetLinksBreakProtected"
	if (refusal.reason === "structureLocked" && refusal.detail === "unreadSheet") return "previewSheetLinksBreakUnread"
	if (refusal.reason === "unsupported" && refusal.detail === "externalLink") return "previewSheetLinksBreakGone"

	return refusalKey(refusal, kind)
}

export function useSheetExternalLinks({ grid, kind, canEdit, text }: SheetExternalLinksOptions): SheetBodyExtension {
	const { t } = useTranslation(["preview", "common"])
	const model = grid.model
	// The dialog opens by a flag of its own: the links it lists (null: being read) stay through its exit animation.
	const [open, setOpen] = useState(false)
	const [links, setLinks] = useState<readonly SheetExternalLink[] | null>(null)
	const [selected, setSelected] = useState<string | null>(null)
	const [breaking, setBreaking] = useState<SheetExternalLink | null>(null)
	const [pending, setPending] = useState(false)
	const version = grid.state.version

	// Read again after every change the session reports (a link broken, an undo).
	useEffect(() => {
		if (!open) return

		let cancelled = false

		model.session.query("externalLinks.list", {}).then(
			listed => {
				if (!cancelled) setLinks(listed)
			},
			() => {
				if (!cancelled) setLinks([])
			}
		)

		return () => {
			cancelled = true
		}
	}, [model, open, version])

	const chosen = links?.find(link => link.book === selected)

	async function breakLink(link: SheetExternalLink): Promise<void> {
		setPending(true)

		// A session closed meanwhile answers with a rejection: nothing was done.
		const result = await model
			.intent()
			.then(() => model.command({ type: "externalLinks.break", book: link.book }))
			.then(
				answer => answer,
				() => null
			)

		setPending(false)

		if (result === null) return

		setBreaking(null)

		if (result.ok) setSelected(null)
		else toast.error(t(breakLinkRefusalKey(result.refusal, kind)), { id: result.refusal.reason })
	}

	const sourceText = (link: SheetExternalLink): string => link.source ?? t("previewSheetLinksNoSource")

	const manager = (
		<Dialog
			open={open}
			onOpenChange={setOpen}
			onOpenChangeComplete={next => {
				if (!next) setLinks(null)
			}}
		>
			<DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
				<DialogHeader>
					<DialogTitle>{t("previewSheetLinksTitle")}</DialogTitle>
					<DialogDescription>{t("previewSheetLinksBody")}</DialogDescription>
				</DialogHeader>
				<div className="overflow-hidden rounded-md border">
					<div className="grid grid-cols-[minmax(0,3fr)_minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1fr)] gap-2 border-b bg-muted px-3 py-1.5 text-xs font-medium text-muted-foreground">
						<span>{t("previewSheetLinksSource")}</span>
						<span>{t("previewSheetLinksType")}</span>
						<span>{t("previewSheetLinksStatus")}</span>
						<span className="text-right">{t("previewSheetLinksFormulas")}</span>
					</div>
					<div
						role="listbox"
						aria-label={t("previewSheetLinksTitle")}
						className="max-h-72 overflow-y-auto"
					>
						{links === null ? null : links.length === 0 ? (
							<p className="px-3 py-6 text-center text-sm text-muted-foreground">{t("previewSheetLinksEmpty")}</p>
						) : (
							links.map(link => {
								const isSelected = link.book === selected

								return (
									<div
										key={link.book}
										role="option"
										tabIndex={0}
										aria-selected={isSelected}
										className={cn(
											"grid h-8 w-full cursor-default grid-cols-[minmax(0,3fr)_minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1fr)] items-center gap-2 px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
											isSelected ? "bg-accent text-accent-foreground" : "hover:bg-muted"
										)}
										onClick={() => {
											setSelected(link.book)
										}}
										onKeyDown={event => {
											if (event.key !== " " && event.key !== "Enter") return

											event.preventDefault()
											setSelected(link.book)
										}}
									>
										<span
											className="truncate"
											title={sourceText(link)}
										>
											<bdi>{sourceText(link)}</bdi>
										</span>
										<span className="truncate">{t(KIND_KEYS[link.kind])}</span>
										<span className="truncate">{t(statusKey(link))}</span>
										<span className="text-right tabular-nums">{link.formulas}</span>
									</div>
								)
							})
						)}
					</div>
				</div>
				<DialogFooter>
					<Button
						variant="outline"
						disabled={!canEdit || chosen === undefined || pending}
						onClick={() => {
							if (chosen !== undefined) setBreaking(chosen)
						}}
					>
						{t("previewSheetLinksBreak")}
					</Button>
					<Button
						variant="outline"
						onClick={() => {
							setOpen(false)
						}}
					>
						{t("previewSheetLinksClose")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)

	const confirm = (
		<ConfirmDialog
			open={breaking !== null}
			pending={pending}
			title={t("previewSheetLinksBreakTitle")}
			body={t("previewSheetLinksBreakBody", { source: breaking === null ? "" : sourceText(breaking) })}
			confirmLabel={t("previewSheetLinksBreak")}
			cancelLabel={t("common:cancel")}
			destructive
			onOpenChange={next => {
				if (!next) setBreaking(null)
			}}
			onConfirm={() => {
				if (breaking !== null) void breakLink(breaking)
			}}
		/>
	)

	if (text || !LINKED_KINDS.has(kind)) return { id: "externalLinks" }

	return {
		id: "externalLinks",
		dialogs: (
			<>
				{manager}
				{confirm}
			</>
		),
		ribbon: {
			editLinks: () => {
				setSelected(null)
				setLinks(null)
				setOpen(true)
			}
		}
	}
}
