import { isImeKeydown } from "@filen/shared/keymap"
import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useNavigate } from "@tanstack/react-router"
import { toast } from "sonner"
import { FolderIcon } from "lucide-react"
import type { DesktopSyncMode, DesktopSyncPlan } from "@filen/shared/desktop"
import { cn } from "@filen/shared"
import { useAccountQuery } from "@/queries/account"
import { log } from "@/lib/log"
import { i18n } from "@/lib/i18n"
import { forgetLastOpened } from "@/features/shell/lib/lastOpened"
import { useDirectoryPicker } from "@/features/drive/hooks/useDirectoryPicker"
import { usePickerNewDirectory } from "@/features/drive/hooks/usePickerNewDirectory"
import { LIST_DIALOG_CLASS } from "@/components/dialogs/listDialog"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Field, FieldLabel } from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Spinner } from "@/components/ui/spinner"
import { SURFACE_RING } from "@/components/ui/surface"
import { syncApi, type ReplaceRemoteTarget } from "@/features/sync/lib/syncStore"
import { syncErrorLabel } from "@/features/sync/lib/syncActions"
import { ROOT_WARNING_KEY } from "@/features/sync/lib/syncErrors.logic"
import { MODE_DESCRIPTION_KEY, MODE_KEY, MODES } from "@/features/sync/lib/syncStatus.logic"
import {
	addPairRequest,
	addPairSteps,
	canAdvance,
	INITIAL_ADD_PAIR_FORM,
	isWholeDrivePick,
	localChoiceOutcome,
	nextStep,
	previousStep,
	remotePick,
	withLocalChoice,
	type AddPairForm,
	type AddPairStep
} from "@/features/sync/components/addPairDialog.logic"
import { RemoteDirectoryChooser } from "@/features/sync/components/remoteDirectoryChooser"
import { ReviewSummary } from "@/features/sync/components/reviewCard"
import { DesktopCallout } from "@/features/desktop/components/desktopCallout"

type Busy = "choosing" | "adding" | "starting" | "removing" | null

// The pair addPair created, paused, with its dry run; until it is started, closing the dialog removes it.
interface AddedPair {
	pairId: string
	plan: DesktopSyncPlan | null
}

const STEP_TITLE: Record<AddPairStep, "addLocalTitle" | "addRemoteTitle" | "addModeTitle" | "addNameTitle"> = {
	local: "addLocalTitle",
	remote: "addRemoteTitle",
	mode: "addModeTitle",
	name: "addNameTitle"
}

const STEP_DESCRIPTION: Record<AddPairStep, "addLocalDescription" | "addRemoteDescription" | "addModeDescription" | "addNameDescription"> =
	{
		local: "addLocalDescription",
		remote: "addRemoteDescription",
		mode: "addModeDescription",
		name: "addNameDescription"
	}

function releasePlan(plan: DesktopSyncPlan | null): void {
	if (plan !== null) {
		syncApi()
			.releasePlan(plan.planId)
			.catch((error: unknown) => {
				log.warn("sync", "plan could not be released", error)
			})
	}
}

// Removes a pair the user never started. Its files stay on both sides. For a move to another cloud directory the old
// pair is already gone, so no pair remains: said once, here, whichever way the dialog closed.
async function discardPair(added: AddedPair, replaced: ReplaceRemoteTarget | null): Promise<void> {
	releasePlan(added.plan)

	try {
		const result = await syncApi().removePair(added.pairId)

		if (!result.ok) {
			toast.error(syncErrorLabel(result.error))

			return
		}

		if (replaced !== null) {
			toast.info(i18n.t("sync:replaceRemoteCancelled"))
		}
	} catch (error) {
		// The pair stays, paused and listed, where the user can remove it.
		log.warn("sync", "unstarted pair could not be removed", error)
		toast.error(i18n.t("sync:errorUnknown"))
	}
}

// The add-pair flow: local directory (chosen in main's own dialog; a refusal blocks, cloud-app warnings do not)
// → remote directory → mode → name → addPair, which adds the pair paused and dry-runs it → the review, where
// Start starts it and closing removes it again. With `replace`, only the remote step: replaceRemoteRoot removes the pair
// and adds it again there with its local directory, mode and name, and the same review follows.
export function AddPairDialog({ onClose, replace }: { onClose: () => void; replace?: ReplaceRemoteTarget | null }) {
	const { t } = useTranslation(["sync", "common", "drive"])
	const navigate = useNavigate()
	const id = useId()
	const accountRoot = useAccountQuery().data?.rootDirUuid
	const picker = useDirectoryPicker()
	// Fixed for the dialog's life (the route keys it by the pair), so the unmount cleanup reads the one it opened with.
	const [replaced] = useState<ReplaceRemoteTarget | null>(replace ?? null)
	const replacing = replaced !== null
	const steps = addPairSteps(replacing)
	const [step, setStep] = useState<AddPairStep>(replacing ? "remote" : "local")
	const [fields, setFields] = useState<Omit<AddPairForm, "remote">>(INITIAL_ADD_PAIR_FORM)
	const [refusal, setRefusal] = useState<{ path: string; message: string } | null>(null)
	const [addError, setAddError] = useState<string | null>(null)
	const [busy, setBusy] = useState<Busy>(null)
	const [added, setAdded] = useState<AddedPair | null>(null)
	// The remote step's new directory, created in the directory open there and opened, so it becomes the pick.
	const newDirectory = usePickerNewDirectory({ picker, available: step === "remote" && added === null, disabled: busy !== null })
	// The dry run expired and planning again found none to page (unconverged): its totals stay, its lists go.
	const [listsGone, setListsGone] = useState(false)
	// A plan asked for again, while it is out: a second click must not leave a plan nothing releases.
	const replanningRef = useRef(false)
	const [wholeDrive, setWholeDrive] = useState(false)
	// The unstarted pair, for the unmount cleanup: leaving the Sync section must not leave it behind, paused.
	const unstartedRef = useRef<AddedPair | null>(null)
	// Set by the unmount cleanup, so a pair addPair answers with after the dialog is gone is removed, not kept.
	const unmountedRef = useRef(false)
	const remote = remotePick(picker.targetUuid, accountRoot, wholeDrive)
	const form: AddPairForm = { ...fields, remote }
	const remoteName =
		remote === null ? null : remote === accountRoot ? t("drive:driveMyDrive") : (picker.namesQuery.data?.[remote] ?? null)

	useEffect(() => {
		// Reset on setup: StrictMode's mount-cleanup-mount must not leave it set.
		unmountedRef.current = false

		return () => {
			unmountedRef.current = true

			const unstarted = unstartedRef.current

			if (unstarted !== null) {
				unstartedRef.current = null
				void discardPair(unstarted, replaced)
			}
		}
	}, [replaced])

	async function close(): Promise<void> {
		const unstarted = unstartedRef.current

		if (unstarted !== null) {
			setBusy("removing")
			unstartedRef.current = null
			await discardPair(unstarted, replaced)
		}

		onClose()

		// The old pair's page is gone with it.
		if (unstarted !== null && replaced !== null) {
			void navigate({ to: "/sync" })
		}
	}

	// The review's dry run expired (the shell releases it minutes after its last read): plan the pair again, from the
	// list's retry. The new plan replaces the old one in both places, so a discard releases the right one.
	async function replan(): Promise<void> {
		const pairId = added?.pairId

		if (pairId === undefined || replanningRef.current) {
			return
		}

		replanningRef.current = true

		try {
			const result = await syncApi().plan(pairId)

			if (!result.ok) {
				toast.error(syncErrorLabel(result.error))

				return
			}

			const plan = result.value

			// Started, removed or closed meanwhile.
			if (unmountedRef.current || unstartedRef.current?.pairId !== pairId) {
				releasePlan(plan)

				return
			}

			if (plan === null) {
				// Nothing to release any more; the recorded totals stay on show.
				unstartedRef.current = { pairId, plan: null }
				setListsGone(true)

				return
			}

			unstartedRef.current = { pairId, plan }
			setAdded({ pairId, plan })
			setListsGone(false)
		} catch (error) {
			log.warn("sync", "pair could not be planned again", error)
			toast.error(t("errorUnknown"))
		} finally {
			replanningRef.current = false
		}
	}

	async function chooseLocal(): Promise<void> {
		setBusy("choosing")

		try {
			const outcome = localChoiceOutcome(await syncApi().chooseLocalDirectory())

			if (outcome.kind === "refused") {
				setRefusal({ path: outcome.path, message: t(outcome.key) })
				setFields(previous => ({ ...previous, local: null }))
			} else if (outcome.kind === "ok") {
				setRefusal(null)
				setAddError(null)
				setFields(previous => {
					const next = withLocalChoice({ ...previous, remote: null }, outcome.choice)

					return { local: next.local, mode: next.mode, name: next.name }
				})
			}
		} catch (error) {
			log.warn("sync", "local directory could not be chosen", error)
			toast.error(t("errorUnknown"))
		} finally {
			setBusy(null)
		}
	}

	// The shell checks the local directory and the new cloud directory before the old pair goes, so those refusals keep
	// it and the step; one the engine makes after the removal leaves no pair ("removed").
	async function replaceRemote(target: ReplaceRemoteTarget, remoteRoot: string): Promise<void> {
		setBusy("adding")
		setAddError(null)

		try {
			const result = await syncApi().replaceRemoteRoot(target.pairId, remoteRoot)

			if (!result.ok) {
				setAddError(syncErrorLabel(result.error))

				return
			}

			const replacedPair = result.value

			// The old pair is gone whichever way it went on.
			forgetLastOpened("sync", target.pairId)

			if (replacedPair.status === "removed") {
				toast.error(t("replaceRemoteRemoved", { reason: syncErrorLabel(replacedPair.error) }))
				leaveRemovedPair()

				return
			}

			const addedPair: AddedPair = { pairId: replacedPair.pairId, plan: replacedPair.plan }

			if (unmountedRef.current) {
				void discardPair(addedPair, target)

				return
			}

			unstartedRef.current = addedPair
			setAdded(addedPair)
		} catch (error) {
			log.warn("sync", "pair could not be moved to another cloud directory", error)
			await recoverFailedReplace(target)
		} finally {
			setBusy(null)
		}
	}

	// The old pair's page is gone: close onto the Sync index.
	function leaveRemovedPair(): void {
		if (!unmountedRef.current) {
			onClose()
			void navigate({ to: "/sync" })
		}
	}

	// The bridge failed without an answer, so whether main removed the old pair is unknown: the shell's overview says.
	// Still there, the step stays to try again; gone, a retry could only be refused, so the dialog leaves its page.
	async function recoverFailedReplace(target: ReplaceRemoteTarget): Promise<void> {
		try {
			const overview = await syncApi().overview()

			if (!overview.pairs.some(pair => pair.id === target.pairId)) {
				forgetLastOpened("sync", target.pairId)
				toast.error(t("errorUnknown"))
				leaveRemovedPair()

				return
			}
		} catch (error) {
			log.warn("sync", "overview could not be read", error)
		}

		setAddError(t("errorUnknown"))
	}

	async function create(): Promise<void> {
		if (replaced !== null) {
			if (remote !== null) {
				await replaceRemote(replaced, remote)
			}

			return
		}

		const request = addPairRequest(form)

		if (request === null) {
			return
		}

		setBusy("adding")
		setAddError(null)

		try {
			const result = await syncApi().addPair(request)

			if (result.ok && unmountedRef.current) {
				void discardPair(result.value, null)

				return
			}

			if (result.ok) {
				unstartedRef.current = result.value
				setAdded(result.value)
			} else {
				// The shell spends the chosen directory's id on every attempt, so it has to be chosen again.
				setAddError(syncErrorLabel(result.error))
				setFields(previous => ({ ...previous, local: null }))
				setStep("local")
			}
		} catch (error) {
			log.warn("sync", "pair could not be added", error)
			setAddError(t("errorUnknown"))
			setFields(previous => ({ ...previous, local: null }))
			setStep("local")
		} finally {
			setBusy(null)
		}
	}

	async function start(): Promise<void> {
		if (added === null) {
			return
		}

		setBusy("starting")

		try {
			const result = await syncApi().startPair(added.pairId)

			if (!result.ok) {
				toast.error(syncErrorLabel(result.error))

				return
			}

			unstartedRef.current = null
			releasePlan(added.plan)
			toast.success(t("addStarted"))
			onClose()
			void navigate({ to: "/sync/$pairId", params: { pairId: added.pairId } })
		} catch (error) {
			log.warn("sync", "pair could not be started", error)
			toast.error(t("errorUnknown"))
		} finally {
			setBusy(null)
		}
	}

	const stepIndex = steps.indexOf(step)
	const back = previousStep(step, steps)
	const forward = nextStep(step, steps)
	const advance = canAdvance(step, form, replacing)

	function renderStep() {
		switch (step) {
			case "local": {
				const warnings = fields.local === null ? [] : fields.local.warnings

				return (
					<div className="flex min-h-0 flex-1 scrollbar-gutter-stable flex-col gap-3 overflow-y-auto">
						{fields.local === null ? null : (
							<div
								className={cn("flex items-center gap-3 rounded-xl px-3 py-2.5", SURFACE_RING)}
								title={fields.local.path}
							>
								<FolderIcon
									aria-hidden="true"
									className="size-4 shrink-0 text-muted-foreground"
								/>
								<span className="min-w-0 flex-1 truncate text-sm">{fields.local.path}</span>
							</div>
						)}
						<Button
							variant={fields.local === null ? "default" : "outline"}
							className="self-start"
							disabled={busy !== null}
							onClick={() => {
								void chooseLocal()
							}}
						>
							{busy === "choosing" ? <Spinner data-icon="inline-start" /> : null}
							{fields.local === null ? t("addChooseLocal") : t("addChooseOtherLocal")}
						</Button>
						{refusal === null ? null : (
							<DesktopCallout tone="error">
								<span className="block truncate font-medium">{refusal.path}</span>
								{refusal.message}
							</DesktopCallout>
						)}
						{addError === null ? null : <DesktopCallout tone="error">{addError}</DesktopCallout>}
						{warnings.map(warning => (
							<DesktopCallout
								key={warning}
								tone="warning"
							>
								{t(ROOT_WARNING_KEY[warning])}
							</DesktopCallout>
						))}
					</div>
				)
			}
			case "remote":
				return (
					<>
						<RemoteDirectoryChooser
							picker={picker}
							disabled={busy !== null}
							leading={newDirectory.leading}
						/>
						{picker.pathStack.length === 0 ? (
							<Field orientation="horizontal">
								<Switch
									id={`${id}-whole-drive`}
									checked={wholeDrive}
									disabled={busy !== null || accountRoot === undefined}
									onCheckedChange={setWholeDrive}
								/>
								<FieldLabel htmlFor={`${id}-whole-drive`}>{t("addRemoteWholeDrive")}</FieldLabel>
							</Field>
						) : null}
						{isWholeDrivePick(remote, accountRoot) ? (
							<DesktopCallout tone="warning">{t("addRemoteWholeDriveWarning")}</DesktopCallout>
						) : null}
						<p className="text-xs text-muted-foreground">
							{remote === null ? t("addRemotePickNone") : t("addRemotePick", { name: remoteName ?? "…" })}
						</p>
						{replacing && addError !== null ? <DesktopCallout tone="error">{addError}</DesktopCallout> : null}
					</>
				)
			case "mode":
				return (
					<RadioGroup
						aria-label={t("addModeTitle")}
						name={`${id}-mode`}
						value={fields.mode}
						className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto"
						onValueChange={(next: unknown) => {
							const mode = MODES.find(candidate => candidate === next)

							if (mode !== undefined) {
								setFields(previous => ({ ...previous, mode }))
							}
						}}
					>
						{MODES.map((mode: DesktopSyncMode) => (
							<label
								key={mode}
								htmlFor={`${id}-${mode}`}
								className={cn(
									"flex cursor-pointer items-start gap-3 rounded-xl px-3 py-2.5 transition-colors hover:bg-muted/60",
									fields.mode === mode && "bg-muted"
								)}
							>
								<RadioGroupItem
									id={`${id}-${mode}`}
									value={mode}
									className="mt-0.5"
								/>
								<span className="flex min-w-0 flex-col gap-0.5">
									<span className="text-sm font-medium">{t(MODE_KEY[mode])}</span>
									<span className="text-sm text-muted-foreground">{t(MODE_DESCRIPTION_KEY[mode])}</span>
								</span>
							</label>
						))}
					</RadioGroup>
				)
			case "name":
				return (
					<div className="flex flex-col gap-2">
						<Label htmlFor={`${id}-name`}>{t("addNameTitle")}</Label>
						<Input
							id={`${id}-name`}
							value={fields.name}
							maxLength={255}
							autoFocus
							disabled={busy !== null}
							className="leading-5"
							onChange={event => {
								const name = event.target.value

								setFields(previous => ({ ...previous, name }))
							}}
							onKeyDown={event => {
								if (
									event.key === "Enter" &&
									!isImeKeydown(event.nativeEvent) &&
									canAdvance("name", form) &&
									busy === null
								) {
									event.preventDefault()
									void create()
								}
							}}
						/>
					</div>
				)
		}
	}

	return (
		<Dialog
			open
			// pendingGuardedOpenChange's gate, inline: close() reads the unstarted-pair ref, so it may only run from
			// the event, never be handed to a call made during render.
			onOpenChange={(next, details) => {
				if (next) {
					return
				}

				if (busy !== null) {
					details.cancel()

					return
				}

				void close()
			}}
		>
			<DialogContent
				closeButtonDisabled={busy !== null}
				className={LIST_DIALOG_CLASS}
			>
				{added === null ? (
					<>
						<DialogHeader>
							<p className="text-xs font-medium text-muted-foreground">
								{replacing
									? t("replaceRemoteTitle")
									: `${t("syncAddPair")} · ${t("addStep", { step: stepIndex + 1, total: steps.length })}`}
							</p>
							<DialogTitle>{t(STEP_TITLE[step])}</DialogTitle>
							<DialogDescription>{t(STEP_DESCRIPTION[step])}</DialogDescription>
						</DialogHeader>
						{renderStep()}
						<DialogFooter className="mt-auto">
							{newDirectory.button}
							{back === null ? null : (
								<Button
									variant="outline"
									disabled={busy !== null || newDirectory.pending}
									onClick={() => {
										setStep(back)
									}}
								>
									{t("addBack")}
								</Button>
							)}
							{forward === null ? (
								<Button
									disabled={busy !== null || newDirectory.pending || !advance}
									onClick={() => {
										void create()
									}}
								>
									{busy === "adding" ? <Spinner data-icon="inline-start" /> : null}
									{replacing ? t("replaceRemoteConfirm") : t("addCreate")}
								</Button>
							) : (
								<Button
									disabled={busy !== null || newDirectory.pending || !advance}
									onClick={() => {
										setStep(forward)
									}}
								>
									{t("addNext")}
								</Button>
							)}
						</DialogFooter>
					</>
				) : (
					<>
						<DialogHeader>
							<DialogTitle>{t("reviewTitleNew")}</DialogTitle>
							<DialogDescription>{t("reviewDescriptionNew")}</DialogDescription>
						</DialogHeader>
						<div className="flex min-h-0 flex-1 scrollbar-gutter-stable flex-col overflow-y-auto">
							<ReviewSummary
								summary={added.plan?.summary ?? null}
								findings={[]}
								planId={listsGone ? null : (added.plan?.planId ?? null)}
								onPlanExpired={() => {
									void replan()
								}}
							/>
						</div>
						{replacing ? <DesktopCallout tone="info">{t("replaceRemoteReviewNote")}</DesktopCallout> : null}
						<DialogFooter className="mt-auto">
							<Button
								variant="outline"
								disabled={busy !== null}
								onClick={() => {
									void close()
								}}
							>
								{busy === "removing" ? <Spinner data-icon="inline-start" /> : null}
								{t("reviewRemove")}
							</Button>
							<Button
								disabled={busy !== null}
								onClick={() => {
									void start()
								}}
							>
								{busy === "starting" ? <Spinner data-icon="inline-start" /> : null}
								{t("reviewStart")}
							</Button>
						</DialogFooter>
					</>
				)}
			</DialogContent>
		</Dialog>
	)
}
