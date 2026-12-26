import { useEffect, useId, useRef } from "react"
import { useTranslation } from "react-i18next"
import { AccessibilityIcon, XIcon } from "lucide-react"
import { cn } from "@filen/shared"
import type { PresentationStore } from "@filen/office/react/presentation"
import {
	ACCESSIBILITY_ERRORS,
	MAX_ACCESSIBILITY_ISSUES,
	type AccessibilityIssue,
	type AccessibilityIssueKind
} from "@filen/office/core/presentation"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { RibbonButton } from "@/features/office/components/ribbon/ribbonControls"
import { outlineName } from "@/features/presentation/components/objectNames"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import { useAccessibilityPane, type AccessibilityPaneStore } from "@/features/presentation/lib/accessibilityPane"
import type { PreviewKey } from "@/lib/i18n"

// The Accessibility pane (Review ▸ Check Accessibility), docked right of the slide as PowerPoint's: the deck's issues as
// errors and warnings, by kind, each with how to fix it. An issue's click shows its slide and selects its object. The
// check runs in the worker when the pane opens and again after edits while it is open.

const KINDS: readonly { readonly kind: AccessibilityIssueKind; readonly label: PreviewKey; readonly fix: PreviewKey }[] = [
	{ kind: "missingAltText", label: "previewPptxAccessibilityMissingAltText", fix: "previewPptxAccessibilityMissingAltTextFix" },
	{ kind: "missingTitle", label: "previewPptxAccessibilityMissingTitle", fix: "previewPptxAccessibilityMissingTitleFix" },
	{ kind: "lowContrast", label: "previewPptxAccessibilityLowContrast", fix: "previewPptxAccessibilityLowContrastFix" },
	{ kind: "duplicateTitle", label: "previewPptxAccessibilityDuplicateTitle", fix: "previewPptxAccessibilityDuplicateTitleFix" },
	{ kind: "readingOrder", label: "previewPptxAccessibilityReadingOrder", fix: "previewPptxAccessibilityReadingOrderFix" }
]

export function AccessibilityPane({
	editor,
	store,
	deck,
	revision,
	phone,
	onShow,
	onLeave
}: {
	editor: PresentationRibbonEditor | undefined
	store: AccessibilityPaneStore
	// Stops a check in the worker once its answer is no longer wanted.
	deck: Pick<PresentationStore, "abortCall">
	// The deck's history revision: the check runs again for each new one while the pane is open.
	revision: number
	phone: boolean
	// Shows the slide at a deck index.
	onShow: (index: number) => void
	// Escape or close: back to the slide.
	onLeave: () => void
}) {
	const { t } = useTranslation("preview")
	const pane = useAccessibilityPane(store)
	const headingId = useId()
	const sectionRef = useRef<HTMLElement | null>(null)
	// The last focus request taken; one from before this mount is not taken again.
	const taken = useRef(pane.focus)
	const session = editor?.session

	useEffect(() => {
		if (pane.open && session !== undefined)
			store.request(session, revision, call => {
				deck.abortCall(call)
			})
	}, [pane.open, session, revision, store, deck])

	useEffect(() => {
		if (pane.focus === taken.current) return

		taken.current = pane.focus
		sectionRef.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: false })
	}, [pane.focus])

	if (!pane.open || editor === undefined) return null

	const report = pane.report
	// Nothing found, with a slide the check could not read.
	const unchecked = report?.unreadable === true && report.issues.length === 0
	const close = (): void => {
		store.setOpen(false)
		onLeave()
	}
	const pick = (issue: AccessibilityIssue): void => {
		onShow(issue.index)

		if (issue.object === undefined) return

		editor.selection.show(issue.slide)
		editor.selection.set([issue.object.id])
	}
	const itemText = (issue: AccessibilityIssue): string => {
		const number = issue.index + 1

		if (issue.object === undefined) return t("previewPptxAccessibilitySlide", { number })

		const name = outlineName(t, issue.object)

		return issue.ratio === undefined
			? t("previewPptxAccessibilityObject", { name, number })
			: t("previewPptxAccessibilityContrast", { name, number, ratio: issue.ratio })
	}
	const section = (errors: boolean) => {
		const kinds = KINDS.filter(entry => ACCESSIBILITY_ERRORS.has(entry.kind) === errors)
			.map(entry => ({ ...entry, issues: report?.issues.filter(issue => issue.kind === entry.kind) ?? [] }))
			.filter(entry => entry.issues.length > 0)

		if (kinds.length === 0) return null

		return (
			<div className="flex flex-col gap-2">
				<h3 className="px-2 text-xs font-medium text-muted-foreground">
					{t(errors ? "previewPptxAccessibilityErrors" : "previewPptxAccessibilityWarnings")}
				</h3>
				{kinds.map(entry => (
					<div
						key={entry.kind}
						className="flex flex-col gap-0.5"
					>
						<h4 className="px-2 text-sm font-medium">
							{t("previewPptxAccessibilityKind", { kind: t(entry.label), count: entry.issues.length })}
						</h4>
						<p className="px-2 pb-1 text-xs text-muted-foreground">{t(entry.fix)}</p>
						<ul className="flex flex-col">
							{entry.issues.map((issue, position) => (
								<li key={`${String(issue.slide)}:${String(issue.object?.id ?? 0)}:${String(position)}`}>
									<button
										type="button"
										className="w-full truncate rounded-sm px-2 py-1 text-left text-sm outline-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50"
										onClick={() => {
											pick(issue)
										}}
									>
										{itemText(issue)}
									</button>
								</li>
							))}
						</ul>
					</div>
				))}
			</div>
		)
	}

	return (
		<section
			ref={sectionRef}
			data-preview-surface
			data-office-pane
			data-accessibility-pane=""
			aria-labelledby={headingId}
			className={cn(
				"flex min-h-0 shrink-0 flex-col bg-background",
				phone ? "max-h-[40dvh] w-full border-b border-border" : "w-64 border-l border-border lg:w-72"
			)}
			onKeyDown={event => {
				if (event.key !== "Escape") return

				event.preventDefault()
				close()
			}}
		>
			<div className="flex shrink-0 items-center justify-between gap-2 border-b border-border py-1 pr-1 pl-3">
				<h2
					id={headingId}
					className="truncate text-sm font-medium"
				>
					{t("previewPptxAccessibilityTitle")}
				</h2>
				<TooltipIconButton
					label={t("previewPptxAccessibilityClose")}
					onClick={close}
				>
					<XIcon />
				</TooltipIconButton>
			</div>
			{report === undefined || unchecked ? (
				<p
					role="status"
					className="p-3 text-sm text-muted-foreground"
				>
					{t(pane.failed || unchecked ? "previewPptxAccessibilityFailed" : "previewPptxAccessibilityLoading")}
				</p>
			) : report.issues.length === 0 ? (
				<p
					role="status"
					className="p-3 text-sm text-muted-foreground"
				>
					{t("previewPptxAccessibilityNone")}
				</p>
			) : (
				<div className="flex min-h-0 flex-1 scrollbar-gutter-stable flex-col gap-4 overflow-y-auto p-1 py-2">
					{section(true)}
					{section(false)}
					{report.capped ? (
						<p className="px-2 text-xs text-muted-foreground">
							{t("previewPptxAccessibilityCapped", { count: MAX_ACCESSIBILITY_ISSUES })}
						</p>
					) : null}
				</div>
			)}
		</section>
	)
}

// Review ▸ Accessibility ▸ Check Accessibility: shows or hides the pane.
export function AccessibilityPaneButton({ disabled }: { disabled: boolean }) {
	const { t } = useTranslation("preview")
	const store = usePresentationEditor()?.accessibilityPane
	const pane = useAccessibilityPane(store)

	return (
		<RibbonButton
			label={t("previewPptxAccessibilityCheck")}
			icon={<AccessibilityIcon />}
			text={t("previewPptxAccessibilityCheck")}
			disabled={disabled || store === undefined}
			pressed={pane.open}
			onClick={() => {
				store?.toggle(true)
			}}
		/>
	)
}
