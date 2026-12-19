import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { clearAllMacroConsents, countMacroConsents } from "@/features/office/macros/consent"
import { SettingsRow } from "@/features/settings/components/settingsLayout"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { Button } from "@/components/ui/button"
import { log } from "@/lib/log"

// null while counting; undefined when the count could not be read.
type MacroFileCount = number | null | undefined

// Office → Macros: how many files have a remembered macro consent (this device's kv, this account), and Clear all,
// which forgets every one and turns macros off in every open document in every tab, removing their sandbox frames.
// Clear all stays available with none remembered: a document enabled for this open only is turned off too.
export function OfficeMacroRows() {
	const { t } = useTranslation(["settings", "common"])
	const [count, setCount] = useState<MacroFileCount>(null)
	const [confirming, setConfirming] = useState(false)
	const [pending, setPending] = useState(false)

	useEffect(() => {
		let live = true

		countMacroConsents().then(
			next => {
				if (live) setCount(next)
			},
			(error: unknown) => {
				log.warn("macros", "files with macros enabled not counted", { error })

				if (live) setCount(undefined)
			}
		)

		return () => {
			live = false
		}
	}, [])

	function clearAll(): void {
		setPending(true)
		clearAllMacroConsents().then(
			() => {
				setPending(false)
				setConfirming(false)
				setCount(0)
			},
			(error: unknown) => {
				log.warn("macros", "files with macros enabled not cleared", { error })
				setPending(false)
				setConfirming(false)
				setCount(undefined)
				toast.error(t("settingsOfficeMacroFilesClearFailed"))
			}
		)
	}

	return (
		<>
			<SettingsRow
				label={t("settingsOfficeMacroFiles")}
				helpId="macroFiles"
				description={t("settingsOfficeMacroFilesDescription")}
			>
				<div
					className="flex min-w-0 items-center gap-3"
					aria-busy={count === null ? true : undefined}
				>
					{typeof count === "number" ? (
						<span className="truncate text-sm text-muted-foreground">
							{count === 0 ? t("settingsOfficeMacroFilesNone") : t("settingsOfficeMacroFilesCount", { count })}
						</span>
					) : null}
					<Button
						type="button"
						variant="outline"
						disabled={count === null || pending}
						aria-label={t("settingsOfficeMacroFilesClearLabel")}
						onClick={() => {
							setConfirming(true)
						}}
					>
						{t("settingsOfficeMacroFilesClear")}
					</Button>
				</div>
			</SettingsRow>
			<ConfirmDialog
				open={confirming}
				pending={pending}
				title={t("settingsOfficeMacroFilesClearTitle")}
				body={t("settingsOfficeMacroFilesClearBody")}
				confirmLabel={t("settingsOfficeMacroFilesClearConfirm")}
				cancelLabel={t("common:cancel")}
				destructive
				onOpenChange={setConfirming}
				onConfirm={clearAll}
			/>
		</>
	)
}
