import { useEffect, useEffectEvent, useState, type ReactNode } from "react"
import type { PdfPageMarksKind } from "@filen/office/core/pdfedit"
import { useTranslation } from "react-i18next"
import { XIcon } from "lucide-react"
import { driveItemName } from "@filen/shared"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import { InputDialog } from "@/components/dialogs/inputDialog"
import { Button } from "@/components/ui/button"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { DriveFilePickerDialog } from "@/features/drive/components/driveFilePickerDialog"
import { narrowToAnyFile } from "@/features/drive/lib/download"
import type { DriveItem } from "@/features/drive/lib/item"
import { PdfExtractDialog, type PdfCopyContext } from "@/features/pdf/pages/extractDialog"
import { batchCopyNames, extractSuffix, partSuffix, reducedSuffix, unsignedSuffix } from "@/features/pdf/pages/names"
import { PdfExportImagesDialog, PdfReduceDialog } from "@/features/pdf/pages/exportDialogs"
import { PdfOrganiseGrid } from "@/features/pdf/pages/organiseGrid"
import { rangeAnchor } from "@/features/pdf/pages/organise.logic"
import { PdfPagesRail, type PdfPagesRailProps } from "@/features/pdf/pages/pagesRail"
import { isPdfItem, usePagesView, usePdfPagesSurface, type PdfPagesSurfaceValue } from "@/features/pdf/pages/pagesSurfaceContext"
import { bookmarkStarts } from "@/features/pdf/pages/pagesSurface.logic"
import { PdfSplitDialog } from "@/features/pdf/pages/splitDialog"
import { PdfPageMarksDialog } from "@/features/pdf/pages/pageMarksDialog"
import { usePdfPagesRailOpen } from "@/features/pdf/pages/railOpen"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { setPdfRailTab, usePdfRailTab } from "@/features/preview/lib/pdfOutlineOpen"
import { pdfjsDrawsThumbnails, thumbnailRenderer } from "@/features/pdf/pages/thumbnailRender"
import { toolEnabled, type PdfToolPanelProps } from "@/features/pdf/tools/registry"

// The editor's page surfaces: the pages rail beside the pages, the Organise grid (the Pages tab's Organise tool), the
// Extract and Split dialogs, the drive picker for inserting a PDF, the second PDF's password prompt and the one-time
// tags notice, and the Pages tools' panels. They share the viewer's document, the editor's engine and the page
// operations through PdfPagesSurfaceContext.

// The size every thumbnail cell is laid out for: the first page's (thumbnails of other sizes are letterboxed).
function useFirstPageSize(document: PdfDomDocument): { readonly width: number; readonly height: number } {
	const [size, setSize] = useState({ width: 612, height: 792 })

	useEffect(() => {
		let live = true

		void document
			.getPage(1)
			.then(page => {
				const viewport = page.getViewport({ scale: 1 })

				if (live) setSize({ width: viewport.width, height: viewport.height })
			})
			.catch(() => undefined)

		return () => {
			live = false
		}
	}, [document])

	return size
}

// What the rail and the grid share: the pages, the selection, the thumbnails, the page operations.
function useRailProps(surface: PdfPagesSurfaceValue): Omit<PdfPagesRailProps, "layout" | "className"> {
	const { controller, document, snapshot } = surface
	const view = usePagesView(controller)
	const size = useFirstPageSize(document)
	const count = document.numPages

	// Pages a change redrew (the editor's revision shown) get new thumbnails.
	const touched = snapshot?.document === document ? snapshot.touched : null

	useEffect(() => {
		if (touched !== null) controller.invalidate(touched.flatMap(page => controller.getSnapshot().ids[page] ?? []))
	}, [controller, touched])

	return {
		pages: view.ids.map(id => ({ id, width: size.width, height: size.height })),
		current: Math.min(view.current, Math.max(0, count - 1)),
		selected: view.selected,
		anchor: rangeAnchor(view.ids, view.anchor, view.selected, view.current),
		onAnchor: index => {
			controller.setAnchor(index)
		},
		onSelect: index => {
			controller.choose(index)
		},
		onSelectionChange: selected => {
			controller.select(selected)
		},
		renderThumbnail: thumbnailRenderer(document, surface.engine),
		editable: toolEnabled("pages", surface.policy).enabled,
		onMove: (pages, to) => {
			controller.move(pages, to)
		},
		onRotate: (pages, degrees) => {
			controller.rotate(pages, degrees)
		},
		onDelete: pages => {
			controller.remove(pages)
		},
		changed: view.changed,
		announcement: view.announcement,
		// Every pdf.js thumbnail reads and decodes its page; the engine's (after the swap) keep the rail's window.
		sparing: surface.ranged && pdfjsDrawsThumbnails(document, surface.engine)
	}
}

// The pages rail, left of the pages (wide views only), while the user has it open (the Pages tab's toggle). With the
// document's outline (`outline`, null for a document without bookmarks) it has two tabs, Pages and Outline.
export function PdfPagesSide({ outline }: { outline: ReactNode }) {
	const open = usePdfPagesRailOpen()

	return open ? <PdfPagesSideRail outline={outline} /> : null
}

function PdfPagesSideRail({ outline }: { outline: ReactNode }) {
	const { t } = useTranslation("preview")
	const surface = usePdfPagesSurface()
	const rail = useRailProps(surface)
	const tab = usePdfRailTab()
	const pages = (
		<PdfPagesRail
			{...rail}
			layout="rail"
		/>
	)

	if (outline === null) {
		return (
			<aside
				aria-label={t("previewPdfPagesRailToggle")}
				className="hidden w-32 shrink-0 border-r border-border bg-muted/30 md:block"
			>
				{pages}
			</aside>
		)
	}

	return (
		<aside
			aria-label={t("previewPdfPagesRailToggle")}
			className={`hidden shrink-0 border-r border-border bg-muted/30 md:flex ${tab === "outline" ? "w-64" : "w-32"}`}
		>
			<Tabs
				value={tab}
				onValueChange={(value: unknown) => {
					if (value === "pages" || value === "outline") setPdfRailTab(value)
				}}
				className="flex min-h-0 w-full flex-col gap-0"
			>
				<TabsList className="m-1 w-auto shrink-0">
					<TabsTrigger value="pages">{t("previewPdfOutlineTabPages")}</TabsTrigger>
					<TabsTrigger value="outline">{t("previewPdfOutlineTabOutline")}</TabsTrigger>
				</TabsList>
				<TabsContent
					value="pages"
					className="min-h-0 flex-1"
				>
					{pages}
				</TabsContent>
				<TabsContent
					value="outline"
					className="flex min-h-0 flex-1 flex-col"
				>
					{outline}
				</TabsContent>
			</Tabs>
		</aside>
	)
}

// The tags notice (once), and the second PDF's password prompt. Mounted before the rail and the tools for as long as the
// document shows, so the controller's pages follow the document's here: page changes need them with the rail closed too.
export function PdfPagesNotices() {
	const { t } = useTranslation("preview")
	const { controller, document } = usePdfPagesSurface()
	const view = usePagesView(controller)
	const count = document.numPages

	useEffect(() => {
		controller.sync(count)
	}, [controller, count])

	return (
		<>
			{view.taggedNotice ? (
				<div
					role="status"
					className="flex shrink-0 items-center gap-2 border-b bg-muted px-3 py-1.5 text-xs text-muted-foreground"
				>
					<p className="min-w-0 flex-1">{t("previewPdfTagged")}</p>
					<TooltipIconButton
						size="icon-xs"
						label={t("previewPdfPagesNoticeDismiss")}
						onClick={() => {
							controller.dismissTagged()
						}}
					>
						<XIcon />
					</TooltipIconButton>
				</div>
			) : null}
			{view.password === null ? null : (
				<InputDialog
					open
					pending={false}
					title={t("previewPdfPasswordTitle")}
					body={view.password.attempt === "retry" ? t("previewPdfPasswordRetryBody") : t("previewPdfPagesInsertPasswordBody")}
					label={t("previewPdfPasswordLabel")}
					secret
					submitLabel={t("previewPdfPasswordSubmit")}
					initialValue=""
					validate={password => password.length > 0}
					onOpenChange={open => {
						if (!open) controller.answerPassword(null)
					}}
					onSubmit={password => {
						controller.answerPassword(password)
					}}
				/>
			)}
		</>
	)
}

// The drive picker for a PDF whose pages go in after the current page.
export function PdfInsertFromFilenDialog({ onClose }: { onClose: () => void }) {
	const { t } = useTranslation("preview")
	const { controller, item } = usePdfPagesSurface()

	return (
		<DriveFilePickerDialog
			title={t("previewPdfPagesInsertPickerTitle")}
			description={t("previewPdfPagesInsertPickerDescription")}
			accept={candidate => isPdfItem(candidate) && candidate.data.uuid !== item.data.uuid}
			onPick={picked => {
				controller.insertPdf({ kind: "drive", file: narrowToAnyFile(picked) })
				onClose()

				return Promise.resolve()
			}}
			onClose={onClose}
		/>
	)
}

// Names already in the PDF's directory, read once per dialog through the tool host (the directory the copies are
// written to): the names the dialog shows are the ones files get.
function useTakenNames(item: DriveItem, read: () => Promise<ReadonlySet<string>>): ReadonlySet<string> {
	const [taken, setTaken] = useState<ReadonlySet<string>>(() => new Set())
	const readNames = useEffectEvent(read)

	useEffect(() => {
		let live = true

		void readNames()
			.then(names => {
				if (live) setTaken(names)
			})
			.catch(() => undefined)

		return () => {
			live = false
		}
	}, [item])

	return taken
}

function useCopyContext(surface: PdfPagesSurfaceValue): PdfCopyContext {
	const view = usePagesView(surface.controller)
	const { toolContext } = surface
	const taken = useTakenNames(surface.item, () => toolContext.host.takenNames())

	// What the dialog says (encryption, signatures) is the editor's to know: it starts while the dialog is open.
	const startEditor = useEffectEvent(() => {
		toolContext.edit(() => Promise.resolve(), undefined, "read")
	})

	useEffect(() => {
		startEditor()
	}, [])

	return {
		name: driveItemName(surface.item),
		pageCount: surface.document.numPages,
		selected: [...view.selected].sort((a, b) => a - b),
		taken,
		encrypted: (surface.snapshot?.state.encryption.method ?? "None") !== "None",
		ownerAccess:
			(surface.snapshot?.state.encryption.method ?? "None") === "None" || surface.snapshot?.state.encryption.access === "owner",
		passwordUnsupported: surface.controller.passwordUnsupported(),
		signed: (surface.snapshot?.state.signatures.fields.length ?? 0) > 0,
		progress: view.progress,
		online: surface.online
	}
}

// Whether to ask the editor to protect new files: as the dialog says, and always while the editor has not read the
// document, when the dialog cannot say whether it is encrypted (the editor protects no copy of one that is not).
function askProtected(surface: PdfPagesSurfaceValue, protect: boolean): boolean {
	return protect || surface.snapshot === null
}

export function PdfExtractPanel({ onClose }: { onClose: () => void }) {
	const { t } = useTranslation("preview")
	const surface = usePdfPagesSurface()
	const context = useCopyContext(surface)

	return (
		<PdfExtractDialog
			{...context}
			onClose={() => {
				if (context.progress === undefined) onClose()
			}}
			onExtract={request => {
				const files = request.files.map(file => ({ ranges: file.ranges, suffix: extractSuffix(t, file.ranges) }))
				const first = files[0]
				const protect = askProtected(surface, request.protect)
				// One file opens as a new unsaved PDF (saved from there); one per page is saved at once.
				const done =
					request.separate || first === undefined
						? surface.controller.makeCopies(files, {
								protect,
								deletes: request.deletes,
								failedKey: "previewPdfExtractFailed"
							})
						: surface.controller.openDraft(first, { protect, deletes: request.deletes })

				void done.then(ended => {
					if (ended) onClose()
				})
			}}
		/>
	)
}

export function PdfSplitPanel({ onClose }: { onClose: () => void }) {
	const { t } = useTranslation("preview")
	const surface = usePdfPagesSurface()
	const context = useCopyContext(surface)
	const [bookmarks, setBookmarks] = useState<readonly number[]>([])

	useEffect(() => {
		let live = true

		void bookmarkStarts(surface.document).then(pages => {
			if (live) setBookmarks(pages)
		})

		return () => {
			live = false
		}
	}, [surface.document])

	return (
		<PdfSplitDialog
			{...context}
			bookmarks={bookmarks}
			onClose={() => {
				if (context.progress === undefined) onClose()
			}}
			onSplit={request => {
				void surface.controller
					.makeCopies(
						request.parts.map((part, index) => ({ ranges: [part.range], suffix: partSuffix(t, index + 1) })),
						{ protect: askProtected(surface, request.protect), deletes: [], failedKey: "previewPdfSplitFailed" }
					)
					.then(saved => {
						if (saved) onClose()
					})
			}}
		/>
	)
}

type OrganiseDialog = "extract" | "split" | "filen" | null

// The Organise grid over the pages (the Pages tab's Organise tool), with its own Insert ▾, Extract and Split.
export function PdfOrganisePanel({ onClose }: { onClose: () => void }) {
	const { t } = useTranslation("preview")
	const surface = usePdfPagesSurface()
	const rail = useRailProps(surface)
	const [dialog, setDialog] = useState<OrganiseDialog>(null)
	const verdict = toolEnabled("pages", surface.policy)
	const { controller } = surface
	const view = usePagesView(controller)
	const signed = !verdict.enabled && verdict.reasonKey === "previewPdfToolSigned"

	return (
		<div className="absolute inset-0 z-20 flex flex-col bg-background">
			{signed ? (
				// Page changes would break the signatures: a copy without them can be organised.
				<div
					role="status"
					className="flex shrink-0 items-center gap-2 border-b bg-muted px-3 py-1.5 text-xs text-muted-foreground"
				>
					<p className="min-w-0 flex-1">{t("previewPdfToolSigned")}</p>
					<Button
						variant="outline"
						size="xs"
						disabled={view.progress !== undefined || !surface.online}
						onClick={() => {
							void controller.makeCopies(
								[{ ranges: [{ first: 1, last: surface.document.numPages }], suffix: unsignedSuffix(t) }],
								{ protect: true, deletes: [], failedKey: "previewPdfExtractFailed" }
							)
						}}
					>
						{t("previewPdfPagesCopyWithoutSignatures")}
					</Button>
				</div>
			) : null}
			<PdfOrganiseGrid
				{...rail}
				{...(verdict.enabled ? {} : { disabledReason: t(verdict.reasonKey) })}
				insert={{
					onBlank: () => {
						controller.insertBlank()
					},
					onFromFilen: () => {
						setDialog("filen")
					},
					onFromDevice: file => {
						controller.insertPdf({ kind: "device", file })
					},
					onImage: file => {
						controller.insertImage(file)
					}
				}}
				onDuplicate={pages => {
					controller.duplicate(pages)
				}}
				onExtract={() => {
					setDialog("extract")
				}}
				onSplit={() => {
					setDialog("split")
				}}
				onClose={onClose}
			/>
			{dialog === "extract" ? (
				<PdfExtractPanel
					onClose={() => {
						setDialog(null)
					}}
				/>
			) : null}
			{dialog === "split" ? (
				<PdfSplitPanel
					onClose={() => {
						setDialog(null)
					}}
				/>
			) : null}
			{dialog === "filen" ? (
				<PdfInsertFromFilenDialog
					onClose={() => {
						setDialog(null)
					}}
				/>
			) : null}
		</div>
	)
}

// The Pages tools' panels: each closes by ending its tool.
export function PdfOrganiseToolPanel({ context }: PdfToolPanelProps) {
	return (
		<PdfOrganisePanel
			onClose={() => {
				context.finish()
			}}
		/>
	)
}

export function PdfInsertFromFilenToolPanel({ context }: PdfToolPanelProps) {
	return (
		<PdfInsertFromFilenDialog
			onClose={() => {
				context.finish()
			}}
		/>
	)
}

export function PdfExtractToolPanel({ context }: PdfToolPanelProps) {
	return (
		<PdfExtractPanel
			onClose={() => {
				context.finish()
			}}
		/>
	)
}

export function PdfSplitToolPanel({ context }: PdfToolPanelProps) {
	return (
		<PdfSplitPanel
			onClose={() => {
				context.finish()
			}}
		/>
	)
}

// Watermark, Header & Footer and Bates numbering: the marks dialog over the document, closed by ending its tool.
function PdfPageMarksPanel({ kind, context }: { kind: PdfPageMarksKind; context: PdfToolPanelProps["context"] }) {
	const surface = usePdfPagesSurface()

	return (
		<PdfPageMarksDialog
			kind={kind}
			pageCount={surface.document.numPages}
			online={surface.online}
			onAdd={plan => surface.controller.addMarks(plan.pages, plan.spec)}
			onClose={() => {
				context.finish()
			}}
		/>
	)
}

export function PdfWatermarkToolPanel({ context }: PdfToolPanelProps) {
	return (
		<PdfPageMarksPanel
			kind="watermark"
			context={context}
		/>
	)
}

export function PdfHeaderFooterToolPanel({ context }: PdfToolPanelProps) {
	return (
		<PdfPageMarksPanel
			kind="headerFooter"
			context={context}
		/>
	)
}

export function PdfBatesToolPanel({ context }: PdfToolPanelProps) {
	return (
		<PdfPageMarksPanel
			kind="bates"
			context={context}
		/>
	)
}

// Tools › Reduce file size: a smaller copy of the whole PDF saved beside it, the tool ending once it is saved.
export function PdfReduceToolPanel({ context }: PdfToolPanelProps) {
	const { t } = useTranslation("preview")
	const surface = usePdfPagesSurface()
	const copy = useCopyContext(surface)
	const suffix = reducedSuffix(t)
	const close = (): void => {
		if (copy.progress === undefined) context.finish()
	}

	return (
		<PdfReduceDialog
			{...copy}
			outputName={batchCopyNames(copy.name, [suffix], copy.taken)[0] ?? copy.name}
			onClose={close}
			onReduce={request => {
				void surface.controller.reduceCopy(request.level, askProtected(surface, request.protect), suffix).then(outcome => {
					if (outcome === "saved") context.finish()
				})
			}}
		/>
	)
}

// Pages › Export as images: pages saved as pictures beside the PDF, the tool ending once every page is saved.
export function PdfExportImagesToolPanel({ context }: PdfToolPanelProps) {
	const surface = usePdfPagesSurface()
	const view = usePagesView(surface.controller)

	return (
		<PdfExportImagesDialog
			pageCount={surface.document.numPages}
			selected={[...view.selected].sort((a, b) => a - b)}
			progress={view.progress}
			online={surface.online}
			onClose={() => {
				if (view.progress === undefined) context.finish()
			}}
			onExport={request => {
				void surface.controller.exportImages(request.pages, request.format, request.dpi).then(saved => {
					if (saved) context.finish()
				})
			}}
		/>
	)
}
