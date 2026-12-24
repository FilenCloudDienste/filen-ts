import { useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { Link } from "@tanstack/react-router"
import { CopyIcon, LinkIcon, CreditCardIcon } from "lucide-react"
import type { PublicLinkExpiration } from "@filen/sdk-rs"
import type { DriveItem } from "@/features/drive/lib/item"
import { createLink, disableLink, updateLink } from "@/features/drive/lib/actions"
import { useDriveItemLinkStatusQuery, type DriveItemLinkStatus } from "@/features/drive/queries/drive"
import { isProAccount } from "@filen/shared"
import { useAccountQuery } from "@/queries/account"
import {
	buildPublicLinkUrl,
	readLinkForm,
	resolveLinkHeroInfo,
	resolvePremiumGateState,
	type LinkFormEdits
} from "@/features/drive/components/linkDialog.logic"
import { ItemHeroTile } from "@/features/drive/components/itemThumbnail"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { copyText } from "@/lib/copyText"
import { formatDateTime } from "@/lib/formatDate"
import { useIsOnline } from "@/lib/useIsOnline"
import type { DriveKey } from "@/lib/i18n"
import { pendingGuardedOpenChange } from "@/components/dialogs/dismissal.logic"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { SecretInput } from "@/components/ui/secretInput"
import { Button, buttonVariants } from "@/components/ui/button"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { Spinner } from "@/components/ui/spinner"
import { Progress } from "@/components/ui/progress"
import { directoryProgressFraction, type DirectoryProgress } from "@/features/drive/lib/directoryProgress"
import { PendingState } from "@/components/pendingState"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { PreviewErrorState } from "@/features/preview/components/previewErrorState"
import { isDesktopBilling, WEB_BILLING_URL } from "@/features/settings/lib/billingLinks"

export interface LinkDialogProps {
	item: DriveItem
	onClose: () => void
}

// Fixed 8-value enum -> a select (module scope: a genuinely static list, mirrors colorDialog.tsx's
// own SWATCHES constant).
const EXPIRATION_OPTIONS: { value: PublicLinkExpiration; labelKey: DriveKey }[] = [
	{ value: "never", labelKey: "driveLinkExpirationNever" },
	{ value: "1h", labelKey: "driveLinkExpirationOneHour" },
	{ value: "6h", labelKey: "driveLinkExpirationSixHours" },
	{ value: "1d", labelKey: "driveLinkExpirationOneDay" },
	{ value: "3d", labelKey: "driveLinkExpirationThreeDays" },
	{ value: "7d", labelKey: "driveLinkExpirationOneWeek" },
	{ value: "14d", labelKey: "driveLinkExpirationTwoWeeks" },
	{ value: "30d", labelKey: "driveLinkExpirationThirtyDays" }
]

// Compact item-hero header — infoDialog.tsx's hero tile at a smaller size, laid out horizontally so it
// reads as a header strip above the form rather than competing with it for vertical space.
function LinkItemHero({ item }: { item: DriveItem }) {
	const { t } = useTranslation("drive")
	const hero = resolveLinkHeroInfo(item)

	return (
		<div className="flex min-w-0 items-center gap-3 rounded-xl bg-muted/40 p-3">
			<ItemHeroTile
				item={item}
				className="size-12 rounded-xl"
				iconClassName="size-6"
			/>
			<div className="flex min-w-0 flex-col">
				<span className="truncate text-sm font-medium select-text">{hero.name}</span>
				<span className="truncate text-xs text-muted-foreground">
					{hero.sizeLabel !== null ? t("driveLinkHeroFileMeta", { size: hero.sizeLabel }) : t(hero.typeLabelKey)}
				</span>
			</div>
		</div>
	)
}

// Under the Enable button while a directory link is made: reading the tree, then linking its items.
function LinkCreateProgress({ progress }: { progress: DirectoryProgress }) {
	const { t } = useTranslation("drive")
	const fraction = directoryProgressFraction(progress)
	const label =
		progress.phase === "reading"
			? t("driveDirectoryReading")
			: t("driveLinkCreatingItems", { done: progress.done, count: progress.total })

	return (
		<div className="flex w-full max-w-64 flex-col items-center gap-1.5">
			<Progress
				value={fraction === undefined ? null : Math.floor(fraction * 100)}
				aria-label={label}
				className="w-full gap-0"
			/>
			<p className="text-xs text-muted-foreground tabular-nums">{label}</p>
		</div>
	)
}

// Public-link management panel — mounted-when-active by the listing's dialog host. Handles BOTH item
// types in one component (unlike color/versions, which are type-specific): status-check first
// (no link yet vs. an existing one to configure), each field edit applies immediately (no batched
// "save" step, matching color-dialog's immediate-apply convention rather than the mobile screen's
// staged-edit-then-header-checkmark one — this is a modal, not a full screen with its own header
// action slot). A single shared `pending` flag gates the whole form during any in-flight write,
// rather than one per field: two concurrent updates would both read the same stale status and the
// second to resolve would silently clobber the first's change. Public links are a premium capability
// (mobile parity) — a non-premium account sees a subscription empty-state instead of any of the above,
// gated by the account query's own state (resolvePremiumGateState) so a still-loading account never
// flashes the gate before settling into "allowed".
export function LinkDialog({ item, onClose }: LinkDialogProps) {
	const { t } = useTranslation(["drive", "common"])
	const linkStatusQuery = useDriveItemLinkStatusQuery(item)
	const accountQuery = useAccountQuery()
	const premiumGate = resolvePremiumGateState(accountQuery.data ? isProAccount(accountQuery.data.subs) : undefined, accountQuery.status)
	const isOnline = useIsOnline()
	const [pending, setPending] = useState(false)
	const [createProgress, setCreateProgress] = useState<DirectoryProgress | null>(null)
	const [passwordEditing, setPasswordEditing] = useState(false)
	const [passwordDraft, setPasswordDraft] = useState("")
	const [confirmDisableOpen, setConfirmDisableOpen] = useState(false)
	const [confirmRemovePasswordOpen, setConfirmRemovePasswordOpen] = useState(false)

	const handleOpenChange = pendingGuardedOpenChange(pending, next => {
		if (!next) {
			onClose()
		}
	})

	async function handleCreate(): Promise<void> {
		setPending(true)
		// A directory starts reading its tree at once; a file link has no phases to show.
		setCreateProgress(item.type === "directory" ? { phase: "reading", fraction: undefined } : null)
		const outcome = await createLink(item, setCreateProgress)
		setPending(false)
		setCreateProgress(null)

		if (outcome.status === "error") {
			toast.error(errorLabel(outcome.dto))
		}
		// createLink already patched the link-status cache on success — this component re-renders
		// into the config-form branch via that query's own observer, nothing further to do here.
	}

	// Resolves whether the write landed, so a caller holding user input keeps it on failure. updateLink leaves the link
	// as it now is in the status cache, a changed one included.
	async function handleUpdate(current: DriveItemLinkStatus, edits: LinkFormEdits): Promise<boolean> {
		setPending(true)
		const outcome = await updateLink(item, current, edits)
		setPending(false)

		switch (outcome.status) {
			case "success":
				return true
			case "error":
				toast.error(errorLabel(outcome.dto))
				return false
			case "gone":
				toast.error(t("driveLinkGoneElsewhere"))
				return false
			case "replaced":
				toast.error(t("driveLinkReplacedElsewhere"))
				return false
		}
	}

	async function handleSavePassword(current: DriveItemLinkStatus): Promise<void> {
		// Sent as typed: the link page checks what a visitor types untrimmed. A blank draft sets nothing.
		const plaintext = passwordDraft

		if (plaintext.trim().length === 0) {
			return
		}

		// A failed save leaves the editor open with the typed password intact for a retry.
		if (!(await handleUpdate(current, { password: { kind: "new", plaintext } }))) {
			return
		}

		setPasswordEditing(false)
		setPasswordDraft("")
	}

	// Reached only through the confirm dialog below (destructive — see driveLinkDisableConfirmBody) —
	// the footer's own Disable button never calls this directly. Closes the confirm dialog
	// unconditionally once the write settles (same shared-tail shape as useDriveDialogHost's own
	// runBulkDialogAction): an error still surfaces via toast, but the confirm prompt itself has
	// nothing further to add once the attempt has been made.
	async function handleDisable(current: DriveItemLinkStatus): Promise<void> {
		setPending(true)
		const outcome = await disableLink(item, current)
		setPending(false)
		setConfirmDisableOpen(false)

		if (outcome.status === "error") {
			toast.error(errorLabel(outcome.dto))
		}
	}

	// Reached only through the remove-password confirm; closes it once the write settles, like handleDisable.
	async function handleRemovePassword(current: DriveItemLinkStatus): Promise<void> {
		await handleUpdate(current, { password: { kind: "cleared" } })
		setConfirmRemovePasswordOpen(false)
	}

	async function handleCopy(url: string): Promise<void> {
		await copyText(url, t("driveLinkUrlCopiedToast"))
	}

	const current = linkStatusQuery.status === "success" ? linkStatusQuery.data : undefined
	const form = current ? readLinkForm(current.status) : null
	const url = current ? buildPublicLinkUrl(item, current) : null

	return (
		<>
			<Dialog
				open
				onOpenChange={handleOpenChange}
			>
				<DialogContent closeButtonDisabled={pending}>
					<DialogHeader>
						<DialogTitle>{t("driveLinkDialogTitle")}</DialogTitle>
					</DialogHeader>
					{premiumGate === "loading" ? (
						<PendingState
							fetchStatus={accountQuery.fetchStatus}
							size="md"
							className="min-h-20"
						/>
					) : premiumGate === "error" ? (
						<PreviewErrorState
							message={errorLabel(accountQuery.error)}
							onRetry={() => {
								void accountQuery.refetch()
							}}
						/>
					) : premiumGate === "gated" ? (
						<Empty className="p-6">
							<EmptyHeader>
								<EmptyMedia>
									<CreditCardIcon />
								</EmptyMedia>
								<EmptyTitle>{t("driveLinkPremiumRequiredTitle")}</EmptyTitle>
								<EmptyDescription>{t("driveLinkPremiumRequiredDescription")}</EmptyDescription>
							</EmptyHeader>
							<EmptyContent>
								{isDesktopBilling() ? (
									<a
										href={WEB_BILLING_URL}
										target="_blank"
										rel="noopener noreferrer"
										onClick={onClose}
										className={buttonVariants({ variant: "outline" })}
									>
										{t("driveLinkUpgradeAction")}
									</a>
								) : (
									<Link
										to="/settings/plans"
										onClick={onClose}
										className={buttonVariants({ variant: "outline" })}
									>
										{t("driveLinkUpgradeAction")}
									</Link>
								)}
							</EmptyContent>
						</Empty>
					) : (
						<>
							<LinkItemHero item={item} />
							{linkStatusQuery.status === "pending" ? (
								<PendingState
									fetchStatus={linkStatusQuery.fetchStatus}
									size="md"
									className="min-h-20"
								/>
							) : linkStatusQuery.status === "error" ? (
								<PreviewErrorState
									message={errorLabel(linkStatusQuery.error)}
									onRetry={() => {
										void linkStatusQuery.refetch()
									}}
								/>
							) : current === null ? (
								<Empty className="p-6">
									<EmptyHeader>
										<EmptyMedia>
											<LinkIcon />
										</EmptyMedia>
										<EmptyTitle>{t("driveLinkNoLinkTitle")}</EmptyTitle>
										<EmptyDescription>{t("driveLinkNoLinkDescription")}</EmptyDescription>
										<EmptyDescription className="text-xs">{t("driveLinkEncryptionNote")}</EmptyDescription>
									</EmptyHeader>
									<EmptyContent>
										<Button
											disabled={pending || !isOnline}
											title={!isOnline ? t("common:offlineActionDisabled") : undefined}
											onClick={() => {
												void handleCreate()
											}}
										>
											{pending && <Spinner data-icon="inline-start" />}
											{t("driveLinkEnableAction")}
										</Button>
										{createProgress !== null ? <LinkCreateProgress progress={createProgress} /> : null}
									</EmptyContent>
								</Empty>
							) : current && form ? (
								<FieldGroup>
									<Field orientation="horizontal">
										<FieldContent>
											<FieldLabel htmlFor="link-downloadable">{t("driveLinkDownloadableLabel")}</FieldLabel>
										</FieldContent>
										<Switch
											id="link-downloadable"
											checked={form.downloadEnabled}
											disabled={pending || !isOnline}
											title={!isOnline ? t("common:offlineActionDisabled") : undefined}
											onCheckedChange={checked => {
												void handleUpdate(current, { downloadEnabled: checked })
											}}
										/>
									</Field>
									<Field>
										<FieldLabel htmlFor="link-expiration">{t("driveLinkExpirationLabel")}</FieldLabel>
										<Select
											items={EXPIRATION_OPTIONS.map(option => ({ value: option.value, label: t(option.labelKey) }))}
											value={form.expiration}
											disabled={pending || !isOnline}
											onValueChange={value => {
												// The select is never rendered with a null/placeholder entry (EXPIRATION_OPTIONS
												// covers every PublicLinkExpiration value), so a null callback value can't occur
												// in practice — the check exists only to satisfy Select's general-purpose type,
												// which allows "no selection" for the cases that do use a placeholder.
												if (value !== null) {
													void handleUpdate(current, { expiration: value })
												}
											}}
										>
											<SelectTrigger
												id="link-expiration"
												title={!isOnline ? t("common:offlineActionDisabled") : undefined}
											>
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												<SelectGroup>
													{EXPIRATION_OPTIONS.map(option => (
														<SelectItem
															key={option.value}
															value={option.value}
														>
															{t(option.labelKey)}
														</SelectItem>
													))}
												</SelectGroup>
											</SelectContent>
										</Select>
										{form.expiresAt !== undefined ? (
											<FieldDescription>
												{t("driveLinkExpiresAt", { date: formatDateTime(form.expiresAt) })}
											</FieldDescription>
										) : null}
									</Field>
									<Field>
										{/* Labels the input only while it shows. No "password" in the id: password managers key on it. */}
										<FieldLabel htmlFor={passwordEditing ? "link-secret" : undefined}>
											{t("driveLinkPasswordLabel")}
										</FieldLabel>
										{passwordEditing ? (
											<form
												className="flex items-center gap-2"
												onSubmit={e => {
													e.preventDefault()

													if (!pending && isOnline) {
														void handleSavePassword(current)
													}
												}}
											>
												<SecretInput
													id="link-secret"
													autoFocus
													value={passwordDraft}
													disabled={pending || !isOnline}
													className="flex-1"
													onChange={e => {
														setPasswordDraft(e.target.value)
													}}
												/>
												<Button
													type="submit"
													size="sm"
													disabled={pending || !isOnline || passwordDraft.trim().length === 0}
													title={!isOnline ? t("common:offlineActionDisabled") : undefined}
												>
													{pending && <Spinner data-icon="inline-start" />}
													{t("driveLinkPasswordSaveAction")}
												</Button>
												<Button
													type="button"
													size="sm"
													variant="ghost"
													disabled={pending || !isOnline}
													title={!isOnline ? t("common:offlineActionDisabled") : undefined}
													onClick={() => {
														setPasswordEditing(false)
														setPasswordDraft("")
													}}
												>
													{t("common:cancel")}
												</Button>
											</form>
										) : (
											<div className="flex items-center gap-2">
												<span className="text-sm text-muted-foreground">
													{form.passwordSet ? t("driveLinkPasswordSetStatus") : t("driveLinkPasswordPlaceholder")}
												</span>
												<Button
													size="sm"
													variant="outline"
													disabled={pending || !isOnline}
													title={!isOnline ? t("common:offlineActionDisabled") : undefined}
													onClick={() => {
														setPasswordEditing(true)
													}}
												>
													{form.passwordSet
														? t("driveLinkPasswordChangeAction")
														: t("driveLinkPasswordSetAction")}
												</Button>
												{form.passwordSet ? (
													<Button
														size="sm"
														variant="ghost"
														disabled={pending || !isOnline}
														title={!isOnline ? t("common:offlineActionDisabled") : undefined}
														onClick={() => {
															setConfirmRemovePasswordOpen(true)
														}}
													>
														{t("driveLinkPasswordRemoveAction")}
													</Button>
												) : null}
											</div>
										)}
									</Field>
									<Field>
										<FieldLabel htmlFor="link-url">{t("driveLinkUrlLabel")}</FieldLabel>
										<div className="flex items-center gap-2">
											<Input
												id="link-url"
												readOnly
												value={url ?? ""}
												className="flex-1"
											/>
											<TooltipIconButton
												variant="outline"
												size="icon"
												disabled={url === null}
												label={t("driveActionCopyLink")}
												onClick={() => {
													if (url !== null) {
														void handleCopy(url)
													}
												}}
											>
												<CopyIcon />
											</TooltipIconButton>
										</div>
									</Field>
								</FieldGroup>
							) : null}
						</>
					)}
					{premiumGate === "allowed" && current ? (
						<DialogFooter>
							<Button
								variant="destructive"
								disabled={pending || !isOnline}
								title={!isOnline ? t("common:offlineActionDisabled") : undefined}
								onClick={() => {
									setConfirmDisableOpen(true)
								}}
							>
								{t("driveLinkDisableAction")}
							</Button>
						</DialogFooter>
					) : null}
				</DialogContent>
			</Dialog>
			{current ? (
				<ConfirmDialog
					open={confirmRemovePasswordOpen}
					pending={pending}
					title={t("driveLinkPasswordRemoveConfirmTitle")}
					body={t("driveLinkPasswordRemoveConfirmBody")}
					confirmLabel={t("driveLinkPasswordRemoveAction")}
					cancelLabel={t("common:cancel")}
					destructive
					onOpenChange={open => {
						if (!open) {
							setConfirmRemovePasswordOpen(false)
						}
					}}
					onConfirm={() => {
						void handleRemovePassword(current)
					}}
				/>
			) : null}
			{current ? (
				<ConfirmDialog
					open={confirmDisableOpen}
					pending={pending}
					title={t("driveLinkDisableConfirmTitle")}
					body={t("driveLinkDisableConfirmBody")}
					confirmLabel={t("driveLinkDisableAction")}
					cancelLabel={t("common:cancel")}
					destructive
					onOpenChange={open => {
						if (!open) {
							setConfirmDisableOpen(false)
						}
					}}
					onConfirm={() => {
						void handleDisable(current)
					}}
				/>
			) : null}
		</>
	)
}
