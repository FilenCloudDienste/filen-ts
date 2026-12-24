import { Trans, useTranslation } from "react-i18next"
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle
} from "@/components/ui/alert-dialog"
import { MacroQualifiedName } from "@/features/office/macros/macroBanner"

// "Run Module.Proc?": the first trigger (a click on a shape or a
// button's activation) in each open document asks before its macro runs; the run controller decides when. Both names
// are attacker text. Cancel is focused, so a stray Enter never starts the run.

export interface TriggerConfirmDialogProps {
	open: boolean
	module: string
	procedure: string
	onRun: () => void
	// `escaped`: Escape closed it.
	onCancel: (escaped: boolean) => void
}

export function TriggerConfirmDialog({ open, module, procedure, onRun, onCancel }: TriggerConfirmDialogProps) {
	const { t } = useTranslation("preview")

	return (
		<AlertDialog
			open={open}
			onOpenChange={(next, details) => {
				if (!next) {
					onCancel(details.reason === "escape-key")
				}
			}}
		>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>
						<Trans
							t={t}
							i18nKey="previewOfficeMacroRunConfirmTitle"
							components={{ name: <MacroQualifiedName parts={[module, procedure]} /> }}
						/>
					</AlertDialogTitle>
					<AlertDialogDescription>{t("previewOfficeMacroTriggerConfirmBody")}</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel autoFocus>{t("previewOfficeMacroCancel")}</AlertDialogCancel>
					<AlertDialogAction onClick={onRun}>{t("previewOfficeMacroRun")}</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	)
}
