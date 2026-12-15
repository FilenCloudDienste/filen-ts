import { useId } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { ChevronDownIcon } from "lucide-react"
import { Radio as RadioPrimitive } from "@base-ui/react/radio"
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group"
import {
	DESKTOP_WEB_CUSTOM_CONCURRENCY_MAX,
	FILES_AT_ONCE_OVERRIDES,
	TRANSFER_PERFORMANCE_PRESETS,
	filesAtOnceOf,
	normalizeFilesAtOnce,
	transferLimitDisplay,
	transferLimitOptions,
	type TransferPerformanceChoice
} from "@filen/shared"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { LoadingState } from "@/components/loadingState"
import { SettingsBlock, SettingsRow } from "@/features/settings/components/settingsLayout"
import { SettingsNumberRow, SettingsSelectRow } from "@/features/settings/components/settingRows"
import { settingsSegmentClass } from "@/features/settings/lib/segmentClass"
import { PRESET_LABEL_KEYS } from "@/features/settings/lib/presetLabels"
import type { SettingsKey } from "@/lib/i18n"
import type { TransferSettingsChange, TransferSettingsValue } from "@/features/settings/lib/transferSettings"
import { appHelpAnchor, type AppHelpId } from "@filen/shared/assistant"

const SPEED_DESCRIPTION_KEYS: Record<TransferPerformanceChoice, SettingsKey> = {
	slowConnection: "settingsTransferSpeedDescriptionGentle",
	batterySaver: "settingsTransferSpeedDescriptionLight",
	balanced: "settingsTransferSpeedDescriptionBalanced",
	performance: "settingsTransferSpeedDescriptionFast",
	maximum: "settingsTransferSpeedDescriptionFastest",
	custom: "settingsTransferSpeedDescriptionCustom"
}

// The Files at once segment standing for Auto.
const AUTO_SEGMENT = 0

function limitLabel(t: TFunction<"settings">, kbps: number): string {
	const display = transferLimitDisplay(kbps)

	switch (display.kind) {
		case "unlimited":
			return t("settingsTransferLimitUnlimited")
		case "mbps":
			return t("settingsTransferLimitMbps", { value: display.value })
		case "kbps":
			return t("settingsTransferLimitKbps", { value: display.value })
	}
}

function limitOptions(t: TFunction<"settings">, stored: number): { value: string; label: string }[] {
	return transferLimitOptions(stored).map(kbps => ({ value: String(kbps), label: limitLabel(t, kbps) }))
}

interface TransferSettingsCardProps {
	// Undefined while the settings load; spinners hold the controls' places.
	value: TransferSettingsValue | undefined
	onChange: (change: TransferSettingsChange) => void
	// Prefixes the controls' ids, unique per card on a page.
	idPrefix: string
	disabled: boolean
	// The app_help entries the Files at once row and the Advanced section answer to; given on one card per page only,
	// so no two cards share an anchor.
	filesAtOnceHelpId?: AppHelpId | undefined
	piecesHelpId?: AppHelpId | undefined
}

// The rows of one Transfers card (layout A), for a SettingsGroup: Speed with its plain description, Files at once,
// the upload and download limits, and Parallel pieces per file under a collapsed Advanced section. Custom shows in the
// Speed select only while it is stored, and cannot be picked there: a number of parallel pieces sets it.
export function TransferSettingsCard({ value, onChange, idPrefix, disabled, filesAtOnceHelpId, piecesHelpId }: TransferSettingsCardProps) {
	const { t } = useTranslation("settings")
	const filesLabelId = useId()
	const speedOptions: { value: TransferPerformanceChoice; label: string; disabled?: boolean }[] = TRANSFER_PERFORMANCE_PRESETS.map(
		preset => ({ value: preset, label: t(PRESET_LABEL_KEYS[preset]) })
	)

	if (value?.preset === "custom") {
		speedOptions.push({ value: "custom", label: t(PRESET_LABEL_KEYS.custom), disabled: true })
	}

	const autoFiles = value === undefined ? undefined : filesAtOnceOf(value.preset, undefined)

	return (
		<>
			<SettingsSelectRow
				label={t("settingsAdvancedTransferPreset")}
				description={value === undefined ? undefined : t(SPEED_DESCRIPTION_KEYS[value.preset])}
				id={`${idPrefix}-speed`}
				options={speedOptions}
				value={value?.preset}
				disabled={disabled}
				onChange={preset => {
					if (preset !== "custom") {
						onChange({ kind: "preset", preset })
					}
				}}
			/>
			<SettingsRow
				label={t("settingsTransferFilesAtOnce")}
				labelId={filesLabelId}
				description={t("settingsTransferFilesAtOnceDescription")}
				helpId={filesAtOnceHelpId}
			>
				{value === undefined || autoFiles === undefined ? (
					<LoadingState
						size="sm"
						className="min-h-8 w-36"
					/>
				) : (
					<RadioGroupPrimitive
						aria-labelledby={filesLabelId}
						value={value.filesAtOnce ?? AUTO_SEGMENT}
						disabled={disabled}
						className="flex w-full min-w-0 gap-0.5 rounded-lg bg-muted p-0.5 sm:w-auto"
						onValueChange={next => {
							onChange({ kind: "filesAtOnce", filesAtOnce: normalizeFilesAtOnce(next) })
						}}
					>
						<RadioPrimitive.Root
							value={AUTO_SEGMENT}
							className={settingsSegmentClass(value.filesAtOnce === undefined)}
						>
							{autoFiles === 0
								? t("settingsTransferFilesAtOnceAutoNoLimit")
								: t("settingsTransferFilesAtOnceAuto", { value: autoFiles })}
						</RadioPrimitive.Root>
						{FILES_AT_ONCE_OVERRIDES.map(count => (
							<RadioPrimitive.Root
								key={count}
								value={count}
								className={settingsSegmentClass(value.filesAtOnce === count)}
							>
								{count}
							</RadioPrimitive.Root>
						))}
					</RadioGroupPrimitive>
				)}
			</SettingsRow>
			<SettingsSelectRow
				label={t("settingsTransferUploadLimit")}
				id={`${idPrefix}-upload`}
				options={value === undefined ? [] : limitOptions(t, value.uploadKbps)}
				value={value === undefined ? undefined : String(value.uploadKbps)}
				disabled={disabled}
				onChange={kbps => {
					onChange({ kind: "uploadKbps", kbps: Number(kbps) })
				}}
			/>
			<SettingsSelectRow
				label={t("settingsTransferDownloadLimit")}
				id={`${idPrefix}-download`}
				options={value === undefined ? [] : limitOptions(t, value.downloadKbps)}
				value={value === undefined ? undefined : String(value.downloadKbps)}
				disabled={disabled}
				onChange={kbps => {
					onChange({ kind: "downloadKbps", kbps: Number(kbps) })
				}}
			/>
			<Collapsible className="divide-y divide-border/60">
				{/* The help anchor of the parallel pieces sits on the header: the row under it is not rendered while
				    the section is collapsed. */}
				<SettingsBlock
					id={piecesHelpId === undefined ? undefined : appHelpAnchor(piecesHelpId)}
					className="py-2"
				>
					<CollapsibleTrigger
						render={
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="group -ml-3"
							/>
						}
					>
						{t("settingsTransferAdvanced")}
						<ChevronDownIcon
							data-icon="inline-end"
							className="transition-transform group-data-[panel-open]:rotate-180"
						/>
					</CollapsibleTrigger>
				</SettingsBlock>
				<CollapsibleContent>
					<SettingsNumberRow
						label={t("settingsAdvancedTransferChunks")}
						description={t("settingsAdvancedTransferChunksDescription")}
						id={`${idPrefix}-pieces`}
						value={value === undefined ? undefined : value.preset === "custom" ? value.customConcurrency : null}
						min={1}
						max={DESKTOP_WEB_CUSTOM_CONCURRENCY_MAX}
						emptyPlaceholder={t("settingsTransferPiecesAutomatic")}
						disabled={disabled}
						onClear={() => {
							onChange({ kind: "preset", preset: "balanced" })
						}}
						onChange={customConcurrency => {
							onChange({ kind: "customConcurrency", customConcurrency })
						}}
					/>
				</CollapsibleContent>
			</Collapsible>
		</>
	)
}
