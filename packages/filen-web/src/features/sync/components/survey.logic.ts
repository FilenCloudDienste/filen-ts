import type { DesktopSyncSurvey, DesktopSyncSurveyList } from "@filen/shared/desktop"
import type { SyncKey } from "@/lib/i18n"

// The counts a survey row can name; each has a plural key of its own.
type SurveyCountKey =
	| "surveyOutside"
	| "surveyOtherDevice"
	| "surveyUnreadable"
	| "surveyCollisions"
	| "surveyInvalidNames"
	| "surveyRuleErrors"
	| "surveyLoops"
	| "surveyIgnored"

export interface SurveyRow {
	tone: "warning" | "info"
	label: { key: SurveyCountKey; count: number } | { key: Extract<SyncKey, "surveyIncomplete" | "surveyRemoteUnverified"> }
	// The list behind it; null when there is none to show.
	list: DesktopSyncSurveyList | null
}

// What the user should know before starting, warnings first; nothing here blocks the start.
export function surveyRows(survey: DesktopSyncSurvey): SurveyRow[] {
	const rows: SurveyRow[] = []

	function add(tone: SurveyRow["tone"], key: SurveyCountKey, count: number, list: DesktopSyncSurveyList | null): void {
		if (count > 0) {
			rows.push({ tone, label: { key, count }, list })
		}
	}

	add("warning", "surveyOutside", survey.outsideDirectories, "outsideDirectories")
	add("warning", "surveyOtherDevice", survey.otherDeviceDirectories, null)
	add("warning", "surveyUnreadable", survey.unreadable, "unreadable")

	// The unreadable items say it already.
	if (!survey.complete && survey.unreadable === 0) {
		rows.push({ tone: "warning", label: { key: "surveyIncomplete" }, list: null })
	}

	add("warning", "surveyCollisions", survey.collisions, "collisions")
	add("warning", "surveyInvalidNames", survey.invalidNames, "invalidNames")
	add("warning", "surveyRuleErrors", survey.ruleErrors, null)

	if (survey.remoteUnverified) {
		rows.push({ tone: "info", label: { key: "surveyRemoteUnverified" }, list: null })
	}

	add("info", "surveyLoops", survey.loops, "loops")
	add("info", "surveyIgnored", survey.ignored, null)

	return rows
}
