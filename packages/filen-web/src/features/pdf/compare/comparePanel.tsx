import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { XIcon } from "lucide-react"
import type { FileVersion } from "@filen/sdk-rs"
import type { PdfCompareChange, PdfCompareResult } from "@filen/office/core/pdfedit"
import { cn } from "@filen/shared"
import type { FileItem } from "@/features/drive/lib/actions"
import { nonCurrentVersions } from "@/features/drive/components/versionsDialog.logic"
import { useFileVersionsQuery } from "@/features/drive/queries/drive"
import { compareFailureKey, compareKindKey, runPdfCompare, type PdfCompareProgress } from "@/features/pdf/compare/compare.logic"
import { PdfCompareError, readPageTexts, readVersionPageTexts } from "@/features/pdf/compare/compareText"
import { useAnnouncement } from "@/features/pdf/tools/liveRegion"
import { PdfSidePanel } from "@/features/pdf/tools/pdfSidePanel"
import type { PdfToolContext, PdfToolPanelProps } from "@/features/pdf/tools/registry"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { formatDateTime } from "@/lib/formatDate"
import { log } from "@/lib/log"
import { useVirtualList } from "@/lib/virtualList"

// Tools › Compare: the text differences between the document shown (unsaved changes included) and an earlier version
// of the file, picked from its versions. Each difference shows its page when chosen. Nothing is changed or saved.

type CompareState =
	| { readonly kind: "pick" }
	| { readonly kind: "running"; readonly version: FileVersion; readonly progress: PdfCompareProgress }
	| { readonly kind: "done"; readonly version: FileVersion; readonly result: PdfCompareResult }
	| { readonly kind: "failed"; readonly version: FileVersion; readonly key: ReturnType<typeof compareFailureKey> }

export function ComparePanel({ context, document }: PdfToolPanelProps) {
	const { t } = useTranslation("preview")
	const file = context.host.versioned

	return (
		<PdfSidePanel aria-label={t("previewPdfCompareTitle")}>
			<div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-3">
				<h2 className="text-sm font-semibold">{t("previewPdfCompareTitle")}</h2>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={t("previewPdfCompareClose")}
					onClick={() => {
						context.finish()
					}}
				>
					<XIcon aria-hidden />
				</Button>
			</div>
			{file === null ? (
				<p className="p-3 text-sm text-muted-foreground">{t("previewPdfCompareNoVersioning")}</p>
			) : (
				<CompareBody
					context={context}
					document={document}
					file={file}
				/>
			)}
		</PdfSidePanel>
	)
}

function CompareBody({ context, document, file }: Pick<PdfToolPanelProps, "context" | "document"> & { readonly file: FileItem }) {
	const { t } = useTranslation("preview")
	const versions = useFileVersionsQuery(file.data)
	const [state, setState] = useState<CompareState>({ kind: "pick" })
	const running = useRef<AbortController | null>(null)

	// The panel closing ends a run (its reads and the earlier version's document).
	useEffect(
		() => () => {
			running.current?.abort()
		},
		[]
	)

	useAnnouncement(context.swap, state.kind === "done" ? t("previewPdfCompareCount", { count: state.result.changes.length }) : null)

	const start = (version: FileVersion): void => {
		running.current?.abort()

		const controller = new AbortController()
		const signal = controller.signal

		running.current = controller
		setState({ kind: "running", version, progress: { read: 0, total: document.numPages } })

		void runPdfCompare(
			{
				currentPages: document.numPages,
				readCurrent: onPage => readPageTexts(document, false, signal, onPage),
				readEarlier: (onOpen, onPage) => readVersionPageTexts(file, version, context.swap.password(), signal, onOpen, onPage)
			},
			progress => {
				if (!signal.aborted) setState({ kind: "running", version, progress })
			}
		).then(
			result => {
				if (!signal.aborted) setState({ kind: "done", version, result })
			},
			(error: unknown) => {
				if (signal.aborted) return

				if (!(error instanceof PdfCompareError)) log.warn("pdf", "compare failed", { error })

				setState({
					kind: "failed",
					version,
					key: compareFailureKey(error instanceof PdfCompareError ? error.failure : "unreadable")
				})
			}
		)
	}

	const cancel = (): void => {
		running.current?.abort()
		running.current = null
		setState({ kind: "pick" })
	}

	if (state.kind === "running") {
		return (
			<div className="flex flex-col gap-3 p-3 text-sm">
				<p
					className="flex items-center gap-2 text-muted-foreground"
					role="status"
				>
					<Spinner aria-hidden="true" />
					{t("previewPdfCompareReading", { read: state.progress.read, total: state.progress.total })}
				</p>
				<Button
					variant="outline"
					onClick={cancel}
				>
					{t("previewPdfCompareCancel")}
				</Button>
			</div>
		)
	}

	if (state.kind === "done" || state.kind === "failed") {
		return (
			<div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
				<h3 className="text-sm font-medium">{t("previewPdfCompareAgainst", { date: formatDateTime(state.version.timestamp) })}</h3>
				{state.kind === "failed" ? (
					<p
						className="text-sm text-destructive"
						role="alert"
					>
						{t(state.key)}
					</p>
				) : (
					<CompareResults
						result={state.result}
						context={context}
					/>
				)}
				<div className="flex flex-wrap gap-2">
					<Button
						variant="outline"
						size="sm"
						onClick={cancel}
					>
						{t("previewPdfCompareOther")}
					</Button>
					<Button
						variant="outline"
						size="sm"
						onClick={() => {
							start(state.version)
						}}
					>
						{t("previewPdfCompareAgain")}
					</Button>
				</div>
			</div>
		)
	}

	const earlier = versions.data === undefined ? null : nonCurrentVersions(versions.data, file)

	return (
		<div className="flex min-h-0 flex-1 flex-col gap-2 p-3 text-sm">
			<p className="text-muted-foreground">{t("previewPdfCompareIntro")}</p>
			{versions.isError ? (
				<p className="text-destructive">{t("previewPdfCompareVersionsFailed")}</p>
			) : earlier === null ? (
				<Spinner aria-hidden="true" />
			) : earlier.length === 0 ? (
				<p className="text-muted-foreground">{t("previewPdfCompareNoVersions")}</p>
			) : (
				<ul
					aria-label={t("previewPdfCompareVersions")}
					className="min-h-0 flex-1 overflow-y-auto"
				>
					{earlier.map(version => (
						<li key={version.uuid}>
							<button
								type="button"
								className="w-full rounded-xl px-2 py-2 text-left outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/30"
								onClick={() => {
									start(version)
								}}
							>
								{formatDateTime(version.timestamp)}
							</button>
						</li>
					))}
				</ul>
			)}
		</div>
	)
}

// A row's two lines (16px and 20px) in its py-1.
const ROW_HEIGHT = 44
const OVERSCAN = 8

function CompareResults({ result, context }: { readonly result: PdfCompareResult; readonly context: PdfToolContext }) {
	const { t } = useTranslation("preview")
	const id = useId()
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	const changes = result.changes
	const list = useVirtualList({
		count: changes.length,
		getScrollElement: () => scrollElement,
		estimateSize: () => ROW_HEIGHT,
		overscan: OVERSCAN
	})
	const pages = context.pages

	if (changes.length === 0) {
		return (
			<p className="text-sm text-muted-foreground">
				{result.oldWords === 0 && result.newWords === 0 ? t("previewPdfCompareNoText") : t("previewPdfCompareSame")}
			</p>
		)
	}

	const label = (change: PdfCompareChange): string => {
		const text =
			change.kind === "changed"
				? t("previewPdfCompareChangedText", { removed: change.removed, added: change.added })
				: change.kind === "added"
					? change.added
					: change.removed

		return t("previewPdfCompareChangeLabel", { kind: t(compareKindKey(change.kind)), page: change.newPage + 1, text })
	}

	return (
		<>
			<p
				id={`${id}-count`}
				className="text-sm text-muted-foreground"
			>
				{t("previewPdfCompareCount", { count: changes.length })}
				{result.capped ? ` ${t("previewPdfCompareCapped", { count: changes.length })}` : ""}
			</p>
			<div
				ref={setScrollElement}
				className="min-h-0 flex-1 scrollbar-gutter-stable overflow-y-auto"
			>
				<ul
					aria-labelledby={`${id}-count`}
					className="relative w-full"
					style={{ height: list.totalSize }}
				>
					{list.virtualItems.map(row => {
						const change = changes[row.index]

						if (change === undefined) return null

						return (
							<li
								key={row.key}
								aria-posinset={row.index + 1}
								aria-setsize={changes.length}
								className="absolute top-0 left-0 w-full"
								style={{ height: ROW_HEIGHT, transform: `translateY(${String(row.start)}px)` }}
							>
								<button
									type="button"
									aria-label={label(change)}
									title={label(change)}
									disabled={pages === undefined}
									className="flex h-full w-full min-w-0 flex-col items-start rounded-xl px-2 py-1 text-left text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/30"
									onClick={() => {
										pages?.show(change.newPage)
									}}
								>
									<span className="text-xs text-muted-foreground">
										{t(compareKindKey(change.kind))} · {t("previewPdfPageNumber", { page: change.newPage + 1 })}
									</span>
									<span className="max-w-full truncate">
										{change.removed.length > 0 ? (
											<del className={cn("text-destructive", change.added.length > 0 && "mr-1")}>
												{change.removed}
											</del>
										) : null}
										{change.added.length > 0 ? <ins className="no-underline">{change.added}</ins> : null}
									</span>
								</button>
							</li>
						)
					})}
				</ul>
			</div>
			<p className="text-xs text-muted-foreground">{t("previewPdfCompareTextOnly")}</p>
		</>
	)
}
