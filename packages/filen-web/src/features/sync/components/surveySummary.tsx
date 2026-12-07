import { useState } from "react"
import { useTranslation } from "react-i18next"
import { ChevronRightIcon, InfoIcon, TriangleAlertIcon } from "lucide-react"
import type { DesktopSyncPreparation, DesktopSyncSurveyEntry, DesktopSyncSurveyList } from "@filen/shared/desktop"
import { cn, formatBytes } from "@filen/shared"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { SURFACE_RING } from "@/components/ui/surface"
import { EntryRow } from "@/features/desktop/components/entryRow"
import { usePagedEntries } from "@/features/sync/hooks/usePagedEntries"
import { syncApi } from "@/features/sync/lib/syncStore"
import { PagedFooter } from "@/features/sync/components/syncEntryRows"
import { surveyRows, type SurveyRow } from "@/features/sync/components/survey.logic"

function SurveyEntry({ list, entry }: { list: DesktopSyncSurveyList; entry: DesktopSyncSurveyEntry }) {
	const { t } = useTranslation("sync")
	const { detail } = entry
	// "" is the directory itself.
	const path = entry.relPath === "" ? t("surveyRootEntry") : entry.relPath

	if (detail === null) {
		return <EntryRow path={path} />
	}

	switch (list) {
		case "outsideDirectories":
		case "loops":
			return (
				<EntryRow
					path={path}
					detail={t("skippedSymlinkTarget", { target: detail })}
				/>
			)
		case "collisions":
			return (
				<EntryRow
					path={path}
					detail={t("surveyCollisionWith", { path: detail })}
				/>
			)
		case "unreadable":
		case "invalidNames":
			return (
				<EntryRow
					path={path}
					detail={detail}
				/>
			)
	}
}

// Read only while open.
function SurveyEntries({ preparationId, list }: { preparationId: string; list: DesktopSyncSurveyList }) {
	const paged = usePagedEntries<DesktopSyncSurveyEntry>(`${preparationId}:${list}`, (offset, limit) =>
		syncApi().preparationPage(preparationId, list, offset, limit)
	)

	return (
		<div className={cn("mt-2 max-h-60 scrollbar-gutter-stable divide-y divide-border/60 overflow-y-auto rounded-xl", SURFACE_RING)}>
			{paged.entries.map((entry, index) => (
				<SurveyEntry
					// Names that are no valid text can read the same; the list only grows at its end.
					key={`${String(index)}:${entry.relPath}`}
					list={list}
					entry={entry}
				/>
			))}
			<PagedFooter paged={paged} />
		</div>
	)
}

function SurveyRowView({ preparationId, row }: { preparationId: string; row: SurveyRow }) {
	const { t } = useTranslation("sync")
	const [open, setOpen] = useState(false)
	const { label, list, tone } = row
	const Icon = tone === "warning" ? TriangleAlertIcon : InfoIcon
	const content = (
		<>
			<Icon
				aria-hidden="true"
				className={cn("mt-0.5 size-4 shrink-0", tone === "warning" ? "text-warning-foreground" : "text-muted-foreground")}
			/>
			<span className="min-w-0 flex-1">{"count" in label ? t(label.key, { count: label.count }) : t(label.key)}</span>
		</>
	)

	if (list === null) {
		return <div className="flex items-start gap-2.5 text-sm">{content}</div>
	}

	return (
		<Collapsible
			open={open}
			onOpenChange={setOpen}
		>
			<CollapsibleTrigger className="flex w-full items-start gap-2.5 rounded-md text-left text-sm focus-ring outline-none">
				{content}
				<ChevronRightIcon
					aria-hidden="true"
					className={cn("mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
				/>
			</CollapsibleTrigger>
			<CollapsibleContent>
				<SurveyEntries
					preparationId={preparationId}
					list={list}
				/>
			</CollapsibleContent>
		</Collapsible>
	)
}

// What the check of a new pair's directory found: its totals, then whatever the user should know before starting.
export function SurveySummary({ preparation }: { preparation: DesktopSyncPreparation }) {
	const { t } = useTranslation("sync")
	const { preparationId, survey } = preparation
	const totals = [
		t("surveyDirectories", { count: survey.directories }),
		t("surveyFiles", { count: survey.files }),
		formatBytes(survey.bytes)
	]

	return (
		<div className="flex flex-col gap-3 p-px">
			<p className="text-sm font-medium">{totals.join(" · ")}</p>
			{surveyRows(survey).map(row => (
				<SurveyRowView
					key={row.label.key}
					preparationId={preparationId}
					row={row}
				/>
			))}
		</div>
	)
}
