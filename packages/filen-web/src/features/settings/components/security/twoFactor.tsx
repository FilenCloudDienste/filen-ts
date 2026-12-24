import { useEffect, useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import QRCode from "react-qr-code"
import { buildOtpauthUri } from "@filen/shared"
import { useBlocker, type ShouldBlockFn } from "@tanstack/react-router"
import { sdkApi } from "@/lib/sdk/client"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { copyText } from "@/lib/copyText"
import { downloadTextFile } from "@/features/settings/lib/downloadTextFile"
import { accountQueryUpdate, type AccountQuerySuccess } from "@/queries/account"
import { pendingGuardedOpenChange } from "@/components/dialogs/dismissal.logic"
import { useIsOnline } from "@/lib/useIsOnline"
import { holdUnload } from "@/lib/unloadGuard"
import { Button } from "@/components/ui/button"
import { DisabledReason, EXPLAINED_DISABLED_CLASS } from "@/components/ui/tooltipIconButton"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { InputDialog } from "@/components/dialogs/inputDialog"
import { SettingsRow } from "@/features/settings/components/settingsLayout"
import { TwoFactorPrompt } from "@/features/settings/components/security/twoFactorPrompt"

interface TwoFactorRowProps {
	accountQuery: AccountQuerySuccess
}

// Module scope, not an inline arrow: useBlocker's registration effect lists shouldBlockFn in its deps.
const blockEveryNavigation: ShouldBlockFn = () => true

// Keeps the page while mounted: a Back gesture or a closing tab would drop the row's state, the only copy
// of the recovery key. A component rather than hooks in the row, so an idle row registers no blocker.
function RecoveryKeyHold() {
	useBlocker({ shouldBlockFn: blockEveryNavigation, enableBeforeUnload: false, withResolver: false })
	useEffect(() => holdUnload(), [])

	return null
}

interface RecoveryKeyPanelProps {
	recoveryKey: string
	onClose: () => void
}

// The 2FA recovery key (the account's ONE-TIME backup code — distinct from the exportMasterKeys
// artifact, see the naming law in locales/en/auth.ts) is shown here exactly once, straight from
// enable2FA's return value, and lives ONLY in TwoFactorRow's state — it is never persisted,
// logged, or refetched. It can only be dismissed via the explicit "I've saved it" confirm; every
// other dismissal route is blocked (pendingGuardedOpenChange with `!saved` as pending) so a stray
// Escape or outside-click can never lose it before the user has acknowledged saving it. RecoveryKeyHold
// holds navigation the same way.
function RecoveryKeyPanel({ recoveryKey, onClose }: RecoveryKeyPanelProps) {
	const { t } = useTranslation("auth")
	const [saved, setSaved] = useState(false)

	const handleOpenChange = pendingGuardedOpenChange(!saved, next => {
		if (!next) {
			onClose()
		}
	})

	async function handleCopy(): Promise<void> {
		await copyText(recoveryKey, t("copiedToClipboard"))
	}

	function handleDownload(): void {
		downloadTextFile(`recovery-key.${String(Date.now())}.txt`, recoveryKey)
	}

	return (
		<Dialog
			open
			onOpenChange={handleOpenChange}
		>
			<DialogContent closeButtonDisabled={!saved}>
				<DialogHeader>
					<DialogTitle>{t("recoveryKeyTitle")}</DialogTitle>
					<DialogDescription>{t("recoveryKeyBody")}</DialogDescription>
				</DialogHeader>
				<div className="rounded-2xl bg-muted p-4 font-mono text-sm break-all select-all">{recoveryKey}</div>
				{/* Single wrapper child so DialogFooter's own flex-col-reverse/sm:flex-row defaults
				(built for a plain cancel+confirm pair) never fight this panel's 3-button stack — the
				actual button order is owned entirely by this inner div. */}
				<DialogFooter>
					<div className="flex w-full flex-col gap-2">
						<div className="flex gap-2">
							<Button
								type="button"
								variant="outline"
								className="flex-1"
								onClick={() => {
									void handleCopy()
								}}
							>
								{t("recoveryKeyCopy")}
							</Button>
							<Button
								type="button"
								variant="outline"
								className="flex-1"
								onClick={handleDownload}
							>
								{t("recoveryKeyDownload")}
							</Button>
						</div>
						<Button
							type="button"
							className="w-full"
							onClick={() => {
								setSaved(true)
								onClose()
							}}
						>
							{t("recoveryKeySavedConfirm")}
						</Button>
					</div>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}

// Row state comes straight from useAccountQuery: `twoFactorEnabled` picks the enable/disable
// branch, `twoFactorKey` (string | undefined — undefined once enabled, or transiently before the
// server has issued one) gates whether the setup step can open at all. Enable is setup dialog (QR +
// secret) → code prompt → one-time recovery key; each step closes before the next opens, so no
// dialog is ever stacked on another. Disable is the destructive path: a confirm, then a code or
// recovery-key prompt; enable has no destructive confirm (turning security ON needs no "are you sure").
function TwoFactorRow({ accountQuery }: TwoFactorRowProps) {
	const { t } = useTranslation(["auth", "settings", "common"])
	const isOnline = useIsOnline()
	const { email, twoFactorEnabled, twoFactorKey } = accountQuery.data
	const setupAvailable = twoFactorKey !== undefined && twoFactorKey.length > 0

	const [setupOpen, setSetupOpen] = useState(false)
	const [enableCodeOpen, setEnableCodeOpen] = useState(false)
	const [enablePending, setEnablePending] = useState(false)
	const [recoveryKey, setRecoveryKey] = useState<string | null>(null)

	const [disableConfirmOpen, setDisableConfirmOpen] = useState(false)
	const [disableCodeOpen, setDisableCodeOpen] = useState(false)
	const [disablePending, setDisablePending] = useState(false)

	// Offline, every action here stays focusable and hoverable and says why it is disabled, through one shared
	// accessible description; any other disabled state (no setup key yet) stays natively disabled.
	const offlineReasonId = useId()
	const offlineReason = isOnline ? undefined : t("common:offlineActionDisabled")
	const offlineExplained = isOnline
		? {}
		: { focusableWhenDisabled: true, "aria-describedby": offlineReasonId, className: EXPLAINED_DISABLED_CLASS }

	async function handleCopySecret(): Promise<void> {
		if (twoFactorKey === undefined) {
			return
		}
		await copyText(twoFactorKey, t("copiedToClipboard"))
	}

	async function handleEnableSubmit(code: string): Promise<void> {
		setEnablePending(true)
		try {
			const key = await sdkApi.enable2FA(code)
			setEnableCodeOpen(false)
			setRecoveryKey(key)
			// A patch, not a read: a failed read would put the page in its error state and unmount the
			// only copy of the key. getUserInfo withholds the setup key while 2FA is on; mirror that.
			accountQueryUpdate(prev => ({ ...prev, twoFactorEnabled: true, twoFactorKey: undefined }))
		} catch (e) {
			toast.error(errorLabel(e))
		} finally {
			setEnablePending(false)
		}
	}

	async function handleDisableSubmit(codeOrRecoveryKey: string): Promise<void> {
		setDisablePending(true)
		try {
			await sdkApi.disable2FA(codeOrRecoveryKey)
			setDisableCodeOpen(false)
			toast.success(t("settings:settingsTwoFactorDisabledSuccess"))
			// The row flips at once; the read is still needed, since disabling issues a new setup key that
			// only getUserInfo returns.
			accountQueryUpdate(prev => ({ ...prev, twoFactorEnabled: false, twoFactorKey: undefined }), { readNow: false })
			void accountQuery.refetch()
		} catch (e) {
			toast.error(errorLabel(e))
		} finally {
			setDisablePending(false)
		}
	}

	return (
		<SettingsRow
			label={t("twoFactorSectionTitle")}
			helpId="twoFactor"
			description={t("twoFactorSectionDescription")}
		>
			<span className="text-sm text-muted-foreground">
				{twoFactorEnabled ? t("settings:settingsTwoFactorOn") : t("settings:settingsTwoFactorOff")}
			</span>
			<DisabledReason
				id={offlineReasonId}
				reason={offlineReason}
			/>
			{twoFactorEnabled ? (
				<Button
					type="button"
					variant="destructive"
					disabled={!isOnline}
					{...offlineExplained}
					onClick={() => {
						setDisableConfirmOpen(true)
					}}
				>
					{t("twoFactorDisableSubmit")}
				</Button>
			) : (
				<Button
					type="button"
					variant="outline"
					disabled={!setupAvailable || !isOnline}
					{...offlineExplained}
					onClick={() => {
						setSetupOpen(true)
					}}
				>
					{t("settings:settingsTwoFactorSetUpAction")}
				</Button>
			)}

			{setupAvailable && (
				<Dialog
					open={setupOpen}
					onOpenChange={setSetupOpen}
				>
					<DialogContent>
						<DialogHeader>
							<DialogTitle>{t("twoFactorSectionTitle")}</DialogTitle>
							<DialogDescription>{t("settings:settingsTwoFactorSetUpDescription")}</DialogDescription>
						</DialogHeader>
						<div className="flex flex-col items-center gap-4">
							<div className="rounded-3xl bg-white p-4">
								<QRCode
									value={buildOtpauthUri(email, twoFactorKey)}
									size={192}
								/>
							</div>
							<Button
								type="button"
								variant="outline"
								onClick={() => {
									void handleCopySecret()
								}}
							>
								{t("twoFactorCopySecret")}
							</Button>
						</div>
						<DialogFooter>
							<Button
								type="button"
								disabled={!isOnline}
								{...offlineExplained}
								onClick={() => {
									setSetupOpen(false)
									setEnableCodeOpen(true)
								}}
							>
								{t("settings:settingsTwoFactorContinue")}
							</Button>
						</DialogFooter>
					</DialogContent>
				</Dialog>
			)}

			<InputDialog
				open={enableCodeOpen}
				pending={enablePending}
				title={t("twoFactorEnterCodeTitle")}
				body={t("twoFactorEnterCodeBody")}
				label={t("twoFactorCode")}
				inputMode="numeric"
				autoComplete="one-time-code"
				maxLength={6}
				submitLabel={t("twoFactorEnableSubmit")}
				validate={value => value.trim().length > 0}
				onOpenChange={setEnableCodeOpen}
				onSubmit={code => {
					void handleEnableSubmit(code)
				}}
			/>

			<ConfirmDialog
				open={disableConfirmOpen}
				pending={false}
				title={t("twoFactorDisableTitle")}
				body={t("twoFactorDisableBody")}
				confirmLabel={t("twoFactorDisableSubmit")}
				cancelLabel={t("common:cancel")}
				destructive
				onOpenChange={setDisableConfirmOpen}
				onConfirm={() => {
					setDisableConfirmOpen(false)
					setDisableCodeOpen(true)
				}}
			/>
			<TwoFactorPrompt
				open={disableCodeOpen}
				pending={disablePending}
				body={t("twoFactorEnterCodeBody")}
				submitLabel={t("twoFactorDisableSubmit")}
				onOpenChange={setDisableCodeOpen}
				onSubmit={codeOrRecoveryKey => {
					void handleDisableSubmit(codeOrRecoveryKey)
				}}
			/>

			{/* From the request on: the server turns 2FA on before its answer brings the key. */}
			{(enablePending || recoveryKey !== null) && <RecoveryKeyHold />}
			{recoveryKey !== null && (
				<RecoveryKeyPanel
					recoveryKey={recoveryKey}
					onClose={() => {
						setRecoveryKey(null)
					}}
				/>
			)}
		</SettingsRow>
	)
}

export { TwoFactorRow }
