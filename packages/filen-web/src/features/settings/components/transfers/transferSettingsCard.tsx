import { useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { ChevronDownIcon } from "lucide-react"
import { Radio as RadioPrimitive } from "@base-ui/react/radio"
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group"
import {
	DESKTOP_WEB_CUSTOM_CONCURRENCY_MAX,
	FILES_AT_ONCE_MAX,
	FILES_AT_ONCE_OVERRIDES,
	TRANSFER_LIMIT_MBPS_MAX,
	TRANSFER_LIMIT_MBPS_MIN,
	TRANSFER_LIMIT_OPTIONS_KBPS,
	TRANSFER_PERFORMANCE_PRESETS,
	cn,
	filesAtOnceOf,
	isFilesAtOncePreset,
	isTransferLimitPreset,
	normalizeFilesAtOnce,
	parseFilesAtOnceInput,
	parseTransferLimitMbpsInput,
	transferLimitMbps,
	type FilesAtOnceOverride,
	type TransferPerformanceChoice
} from "@filen/shared"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Input } from "@/components/ui/input"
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

// The Files at once segments standing for Auto and for Custom.
const AUTO_SEGMENT = 0
const CUSTOM_SEGMENT = -1

// The limit select's Custom option.
const CUSTOM_LIMIT = "custom"

// What a parent's onChange resolves to: whether the change was saved.
type SaveResult = Promise<boolean>

// A row's writes. When a save fails, `revert` gets the remembered custom value from before that write, so the row shows
// what is stored again (Custom closed, the earlier value remembered). Only the latest write reverts: a later pick
// already replaced an earlier one.
function useRowWrites<V>(
	onChange: (value: V) => SaveResult,
	revert: (previous: V | undefined) => void
): (value: V, previous: V | undefined) => void {
	const latestWrite = useRef(0)

	return (value, previous) => {
		latestWrite.current += 1

		const write = latestWrite.current
		void onChange(value).then(saved => {
			if (!saved && latestWrite.current === write) {
				revert(previous)
			}
		})
	}
}

interface CustomNumberFieldProps {
	label: string
	unit: string
	// What the field shows while nothing is typed: the stored custom value, or empty.
	shown: string
	placeholder: string
	inputMode: "numeric" | "decimal"
	// Focused when it appears, right after the user picked Custom with a pointer or from the select.
	autoFocus: boolean
	disabled: boolean
	parse: (text: string) => number | undefined
	onValue: (value: number) => void
	// Left without a valid value (unchanged, empty or junk): the field goes back to what it showed.
	onLeave: () => void
}

// The inline field a Custom choice reveals. A value is committed on Enter or when the field loses focus, never per
// keystroke; Escape drops what was typed. Read-only while disabled, as it is while the parent saves: a browser takes the
// focus off a disabled field.
function CustomNumberField({
	label,
	unit,
	shown,
	placeholder,
	inputMode,
	autoFocus,
	disabled,
	parse,
	onValue,
	onLeave
}: CustomNumberFieldProps) {
	const unitId = useId()
	// null while the field shows `shown`.
	const [draft, setDraft] = useState<string | null>(null)
	const invalid = draft !== null && draft.trim() !== "" && parse(draft) === undefined

	function commit(): void {
		const parsed = draft === null ? undefined : parse(draft)

		setDraft(null)

		if (parsed === undefined) {
			onLeave()
		} else {
			onValue(parsed)
		}
	}

	return (
		<span className="flex items-center gap-2">
			<Input
				aria-label={label}
				aria-describedby={unitId}
				inputMode={inputMode}
				autoFocus={autoFocus}
				className="w-20 text-right leading-5 tabular-nums"
				value={draft ?? shown}
				placeholder={placeholder}
				readOnly={disabled}
				aria-disabled={disabled}
				aria-invalid={invalid}
				onChange={event => {
					setDraft(event.target.value)
				}}
				onBlur={() => {
					// Left while the number it shows is being saved: closing Custom now would show the old choice until then.
					if (!disabled || draft !== null || shown === "") {
						commit()
					}
				}}
				onKeyDown={event => {
					if (event.key === "Enter") {
						event.preventDefault()

						if (!disabled) {
							commit()
						}
					} else if (event.key === "Escape") {
						setDraft(null)
					}
				}}
			/>
			<span
				id={unitId}
				className="text-sm text-muted-foreground"
			>
				{unit}
			</span>
		</span>
	)
}

interface FilesAtOnceRowProps {
	value: TransferSettingsValue | undefined
	disabled: boolean
	helpId: AppHelpId | undefined
	onChange: (filesAtOnce: FilesAtOnceOverride | undefined) => SaveResult
}

// Files at once: Auto, the segment numbers, and Custom with a field for any whole number up to FILES_AT_ONCE_MAX. A
// stored number off the segments shows as Custom; the last custom number is remembered while the card is open, so
// picking Custom again restores it. While Custom is open the field shows that number, so a committed one stays in the
// field, focused, while the parent saves it.
function FilesAtOnceRow({ value, disabled, helpId, onChange }: FilesAtOnceRowProps) {
	const { t } = useTranslation("settings")
	const labelId = useId()
	// Custom picked with no number of its own yet.
	const [opened, setOpened] = useState(false)
	const [remembered, setRemembered] = useState<FilesAtOnceOverride | undefined>(undefined)
	const [focusField, setFocusField] = useState(false)
	// Whether a pointer is picking the Custom segment. The group reports a pointer's pick and an arrow key's alike.
	const customPointer = useRef(false)
	const stored = value?.filesAtOnce
	const storedCustom = stored !== undefined && !isFilesAtOncePreset(stored) ? stored : undefined
	const custom = opened ? (remembered ?? storedCustom) : (storedCustom ?? remembered)
	const customActive = storedCustom !== undefined || opened
	const write = useRowWrites(onChange, previous => {
		setOpened(false)
		setRemembered(previous)
	})
	const autoFiles = value === undefined ? undefined : filesAtOnceOf(value.preset, undefined)

	return (
		<SettingsRow
			label={t("settingsTransferFilesAtOnce")}
			labelId={labelId}
			description={t("settingsTransferFilesAtOnceDescription")}
			helpId={helpId}
		>
			{autoFiles === undefined ? (
				<LoadingState
					size="sm"
					className="min-h-8 w-36"
				/>
			) : (
				// The field goes under the segments, so it never narrows the row's text.
				<div
					className="flex w-full min-w-0 flex-col items-end gap-2 sm:w-auto"
					onBlur={event => {
						// Custom reached with the arrow keys and left with no number: back to the stored choice.
						if (opened && custom === undefined && !event.currentTarget.contains(event.relatedTarget)) {
							setOpened(false)
						}
					}}
				>
					<RadioGroupPrimitive
						aria-labelledby={labelId}
						value={customActive ? CUSTOM_SEGMENT : (stored ?? AUTO_SEGMENT)}
						disabled={disabled}
						className="flex w-full min-w-0 flex-wrap gap-0.5 rounded-lg bg-muted p-0.5 sm:w-auto"
						onValueChange={next => {
							const pointer = customPointer.current

							customPointer.current = false

							if (next === CUSTOM_SEGMENT) {
								setOpened(true)

								if (custom !== undefined && custom !== stored) {
									write(custom, remembered)
								} else {
									// Arrowing onto it leaves focus in the group, so the segments stay arrow-navigable; Tab reaches
									// the field next.
									setFocusField(pointer)
								}

								return
							}

							const picked = normalizeFilesAtOnce(next)

							setOpened(false)

							if (storedCustom !== undefined) {
								setRemembered(storedCustom)
							}

							if (picked !== stored) {
								write(picked, remembered)
							}
						}}
					>
						<RadioPrimitive.Root
							value={AUTO_SEGMENT}
							// Sized to its label, which is longer than the numbers sharing the rest equally.
							className={cn(settingsSegmentClass(stored === undefined && !customActive), "flex-none px-3")}
						>
							{autoFiles === 0
								? t("settingsTransferFilesAtOnceAutoNoLimit")
								: t("settingsTransferFilesAtOnceAuto", { value: autoFiles })}
						</RadioPrimitive.Root>
						{FILES_AT_ONCE_OVERRIDES.map(count => (
							<RadioPrimitive.Root
								key={count}
								value={count}
								className={settingsSegmentClass(stored === count && !customActive)}
							>
								{count}
							</RadioPrimitive.Root>
						))}
						<RadioPrimitive.Root
							value={CUSTOM_SEGMENT}
							className={cn(settingsSegmentClass(customActive), "flex-none px-3")}
							onPointerDown={() => {
								customPointer.current = true
							}}
						>
							{t("settingsTransferCustom")}
						</RadioPrimitive.Root>
					</RadioGroupPrimitive>
					{customActive && (
						<CustomNumberField
							label={t("settingsTransferFilesAtOnceCustomField")}
							unit={t("settingsTransferFilesAtOnceUnit")}
							shown={custom === undefined ? "" : String(custom)}
							placeholder={`1–${String(FILES_AT_ONCE_MAX)}`}
							inputMode="numeric"
							autoFocus={focusField}
							disabled={disabled}
							parse={parseFilesAtOnceInput}
							onValue={next => {
								setFocusField(false)

								// A custom number keeps Custom open, and the field focused, while it is saved.
								if (isFilesAtOncePreset(next)) {
									setOpened(false)
								} else {
									setOpened(true)
									setRemembered(next)
								}

								if (next !== stored) {
									write(next, remembered)
								}
							}}
							onLeave={() => {
								setFocusField(false)

								if (storedCustom === undefined) {
									setOpened(false)
								}
							}}
						/>
					)}
				</div>
			)}
		</SettingsRow>
	)
}

interface LimitRowProps {
	label: string
	fieldLabel: string
	id: string
	// The stored limit in KB/s, 0 for unlimited; undefined while the settings load.
	kbps: number | undefined
	disabled: boolean
	onChange: (kbps: number) => SaveResult
}

// An upload or download limit: Unlimited, the listed MB/s, and Custom with a field in MB/s (one decimal). A stored limit
// off the list shows as Custom with its value, and is rewritten only when a different value is typed; the last custom
// limit is remembered while the card is open.
function LimitRow({ label, fieldLabel, id, kbps, disabled, onChange }: LimitRowProps) {
	const { t } = useTranslation("settings")
	const [opened, setOpened] = useState(false)
	const [remembered, setRemembered] = useState<number | undefined>(undefined)
	const [focusField, setFocusField] = useState(false)
	const storedCustom = kbps !== undefined && !isTransferLimitPreset(kbps) ? kbps : undefined
	const custom = opened ? (remembered ?? storedCustom) : (storedCustom ?? remembered)
	const customActive = storedCustom !== undefined || opened
	const write = useRowWrites(onChange, previous => {
		setOpened(false)
		setRemembered(previous)
	})
	const options = [
		{ value: "0", label: t("settingsTransferLimitUnlimited") },
		...TRANSFER_LIMIT_OPTIONS_KBPS.map(option => ({
			value: String(option),
			label: t("settingsTransferLimitMbps", { value: option / 1024 })
		})),
		{ value: CUSTOM_LIMIT, label: t("settingsTransferCustom") }
	]

	return (
		<SettingsSelectRow
			label={label}
			id={id}
			options={options}
			value={kbps === undefined ? undefined : customActive ? CUSTOM_LIMIT : String(Math.floor(kbps))}
			disabled={disabled}
			onChange={next => {
				if (next === CUSTOM_LIMIT) {
					setOpened(true)

					if (custom !== undefined && custom !== kbps) {
						write(custom, remembered)
					} else {
						setFocusField(true)
					}

					return
				}

				const picked = Number(next)

				setOpened(false)

				if (storedCustom !== undefined) {
					setRemembered(storedCustom)
				}

				if (picked !== kbps) {
					write(picked, remembered)
				}
			}}
		>
			{customActive && (
				<CustomNumberField
					label={fieldLabel}
					unit={t("settingsTransferLimitUnitMbps")}
					shown={custom === undefined ? "" : String(transferLimitMbps(custom))}
					placeholder={`${String(TRANSFER_LIMIT_MBPS_MIN)}–${String(TRANSFER_LIMIT_MBPS_MAX)}`}
					inputMode="decimal"
					autoFocus={focusField}
					disabled={disabled}
					parse={parseTransferLimitMbpsInput}
					onValue={next => {
						setFocusField(false)

						// A custom limit keeps Custom open, and the field focused, while it is saved.
						if (isTransferLimitPreset(next)) {
							setOpened(false)
						} else {
							setOpened(true)
							setRemembered(next)
						}

						// The same MB/s as shown keeps the stored KB/s, which an older build may have set off the tenths.
						if (kbps === undefined || transferLimitMbps(next) !== transferLimitMbps(kbps)) {
							write(next, remembered)
						}
					}}
					onLeave={() => {
						setFocusField(false)

						if (storedCustom === undefined) {
							setOpened(false)
						}
					}}
				/>
			)}
		</SettingsSelectRow>
	)
}

interface TransferSettingsCardProps {
	// Undefined while the settings load; spinners hold the controls' places.
	value: TransferSettingsValue | undefined
	// Resolves to whether the change was saved; a custom value that was not goes back to what is stored.
	onChange: (change: TransferSettingsChange) => SaveResult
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
	const speedOptions: { value: TransferPerformanceChoice; label: string; disabled?: boolean }[] = TRANSFER_PERFORMANCE_PRESETS.map(
		preset => ({ value: preset, label: t(PRESET_LABEL_KEYS[preset]) })
	)

	if (value?.preset === "custom") {
		speedOptions.push({ value: "custom", label: t(PRESET_LABEL_KEYS.custom), disabled: true })
	}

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
						void onChange({ kind: "preset", preset })
					}
				}}
			/>
			<FilesAtOnceRow
				value={value}
				disabled={disabled}
				helpId={filesAtOnceHelpId}
				onChange={filesAtOnce => onChange({ kind: "filesAtOnce", filesAtOnce })}
			/>
			<LimitRow
				label={t("settingsTransferUploadLimit")}
				fieldLabel={t("settingsTransferUploadLimitCustomField")}
				id={`${idPrefix}-upload`}
				kbps={value?.uploadKbps}
				disabled={disabled}
				onChange={kbps => onChange({ kind: "uploadKbps", kbps })}
			/>
			<LimitRow
				label={t("settingsTransferDownloadLimit")}
				fieldLabel={t("settingsTransferDownloadLimitCustomField")}
				id={`${idPrefix}-download`}
				kbps={value?.downloadKbps}
				disabled={disabled}
				onChange={kbps => onChange({ kind: "downloadKbps", kbps })}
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
							void onChange({ kind: "preset", preset: "balanced" })
						}}
						onChange={customConcurrency => {
							void onChange({ kind: "customConcurrency", customConcurrency })
						}}
					/>
				</CollapsibleContent>
			</Collapsible>
		</>
	)
}
