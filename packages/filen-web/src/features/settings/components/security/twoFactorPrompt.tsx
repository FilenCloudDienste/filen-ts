import { useState } from "react"
import { useTranslation } from "react-i18next"
import { InputDialog } from "@/components/dialogs/inputDialog"

interface TwoFactorPromptProps {
	open: boolean
	pending: boolean
	// Shown in code mode; the recovery-key mode brings its own.
	body: string
	submitLabel: string
	onOpenChange: (open: boolean) => void
	onSubmit: (codeOrRecoveryKey: string) => void
}

// Confirms an action on an account that already has two-factor on, where the server takes the recovery key
// as well as a code (enabling takes only a code and must not use this). One dialog per mode, never both
// open: each blanks its field when it opens, so switching never carries a value over.
function TwoFactorPrompt({ open, pending, body, submitLabel, onOpenChange, onSubmit }: TwoFactorPromptProps) {
	const { t } = useTranslation("auth")
	const [useRecoveryKey, setUseRecoveryKey] = useState(false)

	// Also covers the caller closing it after a success, which never goes through onOpenChange.
	if (!open && useRecoveryKey) {
		setUseRecoveryKey(false)
	}

	const shared = {
		pending,
		submitLabel,
		validate: (value: string) => value.trim().length > 0,
		onOpenChange,
		onSubmit: (value: string) => {
			onSubmit(value.trim())
		}
	}

	return (
		<>
			<InputDialog
				{...shared}
				open={open && !useRecoveryKey}
				title={t("twoFactorEnterCodeTitle")}
				body={body}
				label={t("twoFactorCode")}
				inputMode="numeric"
				autoComplete="one-time-code"
				maxLength={6}
				secondaryAction={{
					label: t("twoFactorUseRecoveryKey"),
					onClick: () => {
						setUseRecoveryKey(true)
					}
				}}
			/>
			<InputDialog
				{...shared}
				open={open && useRecoveryKey}
				title={t("twoFactorSectionTitle")}
				body={t("twoFactorEnterRecoveryKeyBody")}
				label={t("twoFactorRecoveryKeyInput")}
				autoComplete="off"
				secondaryAction={{
					label: t("twoFactorUseCode"),
					onClick: () => {
						setUseRecoveryKey(false)
					}
				}}
			/>
		</>
	)
}

export { TwoFactorPrompt }
