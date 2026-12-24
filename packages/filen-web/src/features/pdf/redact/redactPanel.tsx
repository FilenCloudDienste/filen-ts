import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import type { RedactionFailure, RedactionFinding, RedactionQuery } from "@filen/office/core/pdfedit/redactVerify"
import { usePdfEditSession, type PdfEditSessionModel, type PdfEditSnapshot } from "@filen/office/react/pdfedit"
import { ApplyRedactionsDialog, type ApplyRedactionsOptions } from "@/features/pdf/redact/applyRedactionsDialog"
import { FindRedactPanel } from "@/features/pdf/redact/findRedactPanel"
import { applyRedactions, findForRedaction } from "@/features/pdf/redact/redactFlow"
import { RedactionMarksList } from "@/features/pdf/redact/redactionMarksList"
import { choiceCarriesOver, sameFindings, type RedactMode } from "@/features/pdf/redact/redaction.logic"
import { useRedactionMarks } from "@/features/pdf/redact/useRedactionMarks"
import { useToolSession } from "@/features/pdf/session/useToolSession"
import { PdfSidePanel } from "@/features/pdf/tools/pdfSidePanel"
import type { PdfToolPanelProps } from "@/features/pdf/tools/registry"

// The Redact tools' side panel: Find & redact (its mode), the marks waiting to be applied, and Apply redactions…,
// which applies every mark, saves the result (a copy "name (redacted).pdf" by default) and has it verified before
// anything is uploaded. A copy leaves this file as it was saved; a new version shows the earlier-versions warning.

interface RedactPanelProps extends PdfToolPanelProps {
	readonly mode: RedactMode
}

// A search's results and the document revision they are of (an object of its own per change and per session): their
// pages and quads mean nothing in another.
interface Found {
	readonly document: PdfEditSnapshot["document"]
	readonly query: RedactionQuery
	readonly findings: readonly RedactionFinding[]
}

interface Outcome {
	readonly found: Found | null
	// The last search failed (the engine's error, or the editor never ran it): said as such, never as "no matches".
	readonly failed: boolean
	// The results replace ones the document changed under before they were marked.
	readonly changed: boolean
}

const NO_OUTCOME: Outcome = { found: null, failed: false, changed: false }

async function search(session: PdfEditSessionModel, query: RedactionQuery): Promise<Found | null> {
	const findings = await findForRedaction(session, query)

	return findings === null ? null : { document: session.getSnapshot().document, query, findings }
}

// Whether `found` still describes the document `session` holds. An undo or redo on its way (they do not wait for the
// changes queued before them) may move what was found.
function isCurrent(session: PdfEditSessionModel, found: Found): boolean {
	const { document, pending } = session.getSnapshot()

	return document === found.document && pending === 0
}

// The panel of each Redact tool.
export function RedactAreaPanel(props: PdfToolPanelProps) {
	return (
		<RedactPanel
			{...props}
			mode="area"
		/>
	)
}

export function RedactTextPanel(props: PdfToolPanelProps) {
	return (
		<RedactPanel
			{...props}
			mode="text"
		/>
	)
}

export function RedactFindPanel(props: PdfToolPanelProps) {
	return (
		<RedactPanel
			{...props}
			mode="find"
		/>
	)
}

function RedactPanel({ context, mode }: RedactPanelProps) {
	const { t } = useTranslation("preview")
	const { session, stale } = useToolSession(context)
	// A mark chosen in the list shows its page (absent where the viewer has no page navigation).
	const pages = context.pages
	const snapshot = usePdfEditSession(session)
	const [{ found, failed, changed }, setOutcome] = useState<Outcome>(NO_OUTCOME)
	// Searches asked for and not yet answered.
	const [searches, setSearches] = useState(0)
	const outcome = useRef<HTMLDivElement | null>(null)
	const [open, setOpen] = useState(false)
	const [busy, setBusy] = useState(false)
	const [failure, setFailure] = useState<RedactionFailure | null>(null)
	const [taken, setTaken] = useState<ReadonlySet<string>>(new Set())
	const marks = useRedactionMarks(session, busy, stale)

	// The outcome of a search is below its form, past the panel's fold in most windows.
	useEffect(() => {
		if (found !== null || failed) outcome.current?.scrollIntoView({ block: "nearest" })
	}, [found, failed])

	const searchFor = (query: RedactionQuery): void => {
		setSearches(count => count + 1)
		setOutcome(held => ({ ...held, failed: false, changed: false }))
		context.edit(
			async current => {
				const answered = await search(current, query)

				setOutcome({ found: answered, failed: answered === null, changed: false })
				setSearches(count => count - 1)
			},
			() => {
				setOutcome({ found: null, failed: true, changed: false })
				setSearches(count => count - 1)
			},
			"read"
		)
	}

	// Marks the chosen results. When the document changed since the search (a page deleted, turned or moved, text edited,
	// an undo), the query runs again first: with the same answer the chosen ones are marked as they are. With another, or a
	// choice between pages the answer cannot tell apart, nothing is, and the new results are shown instead.
	const markChosen = (from: Found, chosen: readonly RedactionFinding[]): void => {
		const mark = (current: PdfEditSessionModel): Promise<unknown> =>
			current.dispatch("redact.markFindings", { findings: chosen.map(finding => ({ page: finding.page, quads: finding.quads })) })

		setOutcome(NO_OUTCOME)
		context.edit(async current => {
			if (isCurrent(current, from)) return mark(current)

			setSearches(count => count + 1)

			const again = await search(current, from.query)

			setSearches(count => count - 1)

			if (
				again !== null &&
				sameFindings(from.findings, again.findings) &&
				choiceCarriesOver(from.findings, chosen) &&
				isCurrent(current, again)
			)
				return mark(current)

			setOutcome({ found: again, failed: again === null, changed: again !== null })
		})
	}

	const apply = (options: ApplyRedactionsOptions): void => {
		setBusy(true)
		setFailure(null)
		void applyRedactions(context, {
			...options,
			copySuffix: number => (number <= 1 ? t("previewPdfRedactCopySuffix") : t("previewPdfRedactCopySuffixNumbered", { number }))
		}).then(applied => {
			setBusy(false)

			switch (applied.kind) {
				case "saved":
					setOpen(false)

					if (applied.copy === null) toast.success(t("previewPdfRedactSaved"))
					else {
						toast.success(t("previewPdfRedactSavedCopy", { name: applied.copy }))
						// The copy holds the redaction: this file goes back to how it was saved.
						context.host.close()
					}

					context.finish()
					break
				case "refused":
					setFailure(applied.failure)
					break
				case "failed":
					toast.error(t("previewPdfRedactSaveFailed"))
					break
				case "cancelled":
					// Nothing to apply stays quiet; a save that could not start is said (the steps were undone).
					if (applied.reason === "save") toast.error(t("previewPdfSaveFailed"))
					break
			}
		})
	}

	const marksList = (
		<RedactionMarksList
			marks={marks}
			disabled={busy}
			compact={mode === "find"}
			onSelect={
				pages === undefined
					? undefined
					: mark => {
							pages.show(mark.page)
						}
			}
			onRemove={mark => {
				context.edit(current => current.dispatch("redact.removeMark", { page: mark.page, id: mark.id }))
			}}
			onApply={() => {
				setFailure(null)
				setOpen(true)
				void context.host.takenNames().then(setTaken, () => undefined)
			}}
		/>
	)

	return (
		<PdfSidePanel aria-label={t("previewPdfRedactPanel")}>
			{mode === "find" ? (
				// The form takes what the marks leave and scrolls; on a phone the sheet is too low for that and scrolls whole.
				<div className="min-h-0 flex-1 overflow-y-auto sm:flex sm:flex-col sm:overflow-visible">
					<div className="border-b sm:min-h-0 sm:flex-1 sm:scrollbar-gutter-stable sm:overflow-y-auto">
						<FindRedactPanel
							findings={found?.findings ?? null}
							searching={searches > 0}
							failed={failed}
							changed={changed}
							markDisabled={(snapshot?.pending ?? 0) > 0}
							outcomeRef={outcome}
							onSearch={searchFor}
							onMark={chosen => {
								if (found !== null) markChosen(found, chosen)
							}}
							onClose={() => {
								context.finish()
							}}
						/>
					</div>
					{marksList}
				</div>
			) : (
				<div className="min-h-0 flex-1">{marksList}</div>
			)}
			<ApplyRedactionsDialog
				open={open}
				onOpenChange={setOpen}
				fileName={context.host.fileName}
				takenNames={taken}
				canSaveInPlace={context.host.canSaveInPlace}
				tagged={snapshot?.state.tagged ?? false}
				busy={busy}
				failure={failure}
				onApply={apply}
			/>
		</PdfSidePanel>
	)
}
