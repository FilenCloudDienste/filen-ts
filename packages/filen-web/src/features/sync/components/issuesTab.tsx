import { useEffect, useEffectEvent, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { useShallow } from "zustand/shallow"
import { CircleCheckIcon } from "lucide-react"
import type {
	DesktopSyncDeletionDecision,
	DesktopSyncHalt,
	DesktopSyncHeldConflict,
	DesktopSyncHeldDeletions,
	DesktopSyncProblem,
	DesktopSyncRefusal,
	DesktopSyncRetryOutcome,
	DesktopSyncResolution,
	DesktopSyncUnsyncable
} from "@filen/shared/desktop"
import { DESKTOP_SYNC_PROBLEMS_KEPT } from "@filen/shared/desktop"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { EmptyMessage } from "@/components/emptyMessage"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { SettingsBlock, SettingsGroup } from "@/features/settings/components/settingsLayout"
import { type PagedEntries, usePagedEntries } from "@/features/sync/hooks/usePagedEntries"
import { useSyncRead } from "@/features/sync/hooks/useSyncRead"
import { syncApi, useSyncStore } from "@/features/sync/lib/syncStore"
import { copyText } from "@/lib/copyText"
import { runSyncAction } from "@/features/sync/lib/syncActions"
import {
	bulkResolutions,
	canRestoreHeld,
	CONFLICTS_BULK,
	conflictDetailKey,
	conflictResolvedToast,
	conflictsResolvedTone,
	DELETION_DECISION_KEY,
	HALT_KEY,
	HELD_REASON_KEY,
	isRootRuleFile,
	problemPath,
	REFUSAL_KEY,
	SCAN_GAP_KEY
} from "@/features/sync/lib/syncStatus.logic"
import { EntryRow } from "@/features/desktop/components/entryRow"
import { ActionEntry, PagedFooter, ProblemEntry, SyncReadError, UnsyncableEntry } from "@/features/sync/components/syncEntryRows"
import { PlannedEntries } from "@/features/sync/components/plannedEntries"
import { SkippedSymlinksSection } from "@/features/sync/components/skippedSymlinksSection"

const RESOLUTIONS: readonly { value: DesktopSyncResolution; key: "conflictKeepLocal" | "conflictKeepRemote" | "conflictKeepBoth" }[] = [
	{ value: "keepLocal", key: "conflictKeepLocal" },
	{ value: "keepRemote", key: "conflictKeepRemote" },
	{ value: "keepBoth", key: "conflictKeepBoth" }
]

const NONE: ReadonlySet<string> = new Set()

// Paths acted on since the list named `key` was read. A new read lists what the shell still holds, so a path that
// comes back shows again.
interface Hidden {
	key: string
	paths: ReadonlySet<string>
}

function useHidden(key: string): { hidden: ReadonlySet<string>; hide: (readKey: string, relPath: string) => void } {
	const [state, setState] = useState<Hidden>(() => ({ key, paths: NONE }))

	return {
		hidden: state.key === key ? state.paths : NONE,
		hide: (readKey, relPath) => {
			setState(previous =>
				previous.key === readKey
					? { key: readKey, paths: new Set(previous.paths).add(relPath) }
					: { key: readKey, paths: new Set([relPath]) }
			)
		}
	}
}

// Every conflict resolved the same way, after a confirmation, in one shell call. The toast counts down from the
// overview's count, which drops as the batches go. `busy` while a single row resolves, which the run would list too.
// `allowed`: the resolutions every listed conflict allows.
function ResolveAll({
	pairId,
	count,
	busy,
	allowed,
	onRunning
}: {
	pairId: string
	count: number
	busy: boolean
	allowed: readonly DesktopSyncResolution[]
	onRunning: (running: boolean) => void
}) {
	const { t } = useTranslation(["sync", "common"])
	const [confirming, setConfirming] = useState(false)
	// Kept while the dialog closes, so its text stays.
	const [choice, setChoice] = useState<DesktopSyncResolution>("keepLocal")
	const [toastId, setToastId] = useState<string | number | null>(null)

	useEffect(() => {
		if (toastId !== null) {
			toast.loading(t("conflictsResolvingAll", { count }), { id: toastId })
		}
	}, [toastId, count, t])

	async function resolveAll(resolution: DesktopSyncResolution): Promise<void> {
		const id = toast.loading(t("conflictsResolvingAll", { count }))

		setConfirming(false)
		setToastId(id)
		onRunning(true)

		const done = await runSyncAction(() => syncApi().resolveConflicts(pairId, resolution, count))

		setToastId(null)
		onRunning(false)

		if (done === null) {
			toast.dismiss(id)

			return
		}

		const kept = t(CONFLICTS_BULK[resolution].kept, { count: done.value.resolved })
		const failed = t("conflictsResolveAllFailed", { count: done.value.failed })

		switch (conflictsResolvedTone(done.value)) {
			case "success": {
				toast.success(kept, { id })

				break
			}

			case "warning": {
				toast.warning(kept, { id, description: failed })

				break
			}

			case "error": {
				toast.error(failed, { id })

				break
			}
		}
	}

	return (
		<>
			<SettingsBlock className="flex flex-wrap justify-end gap-2">
				{RESOLUTIONS.filter(resolution => allowed.includes(resolution.value)).map(resolution => (
					<Button
						key={resolution.value}
						variant="outline"
						size="sm"
						disabled={toastId !== null || busy}
						onClick={() => {
							setChoice(resolution.value)
							setConfirming(true)
						}}
					>
						{toastId === null ? null : <Spinner data-icon="inline-start" />}
						{t(CONFLICTS_BULK[resolution.value].label)}
					</Button>
				))}
			</SettingsBlock>
			<ConfirmDialog
				open={confirming}
				pending={false}
				title={t("conflictsResolveAllTitle")}
				body={t(CONFLICTS_BULK[choice].body, { count })}
				confirmLabel={t(CONFLICTS_BULK[choice].label)}
				cancelLabel={t("common:cancel")}
				destructive={CONFLICTS_BULK[choice].destructive}
				onOpenChange={setConfirming}
				onConfirm={() => {
					void resolveAll(choice)
				}}
			/>
		</>
	)
}

// A listed conflict with the number of the read that listed it.
type ListedConflict = DesktopSyncHeldConflict & { read: number }

// Conflicts a page at a time, each with the resolutions that can clear it, and all of them at once. The list is read
// again in place when the count changes; a resolved row hides at once, before the overview catches up.
function ConflictsSection({ pairId, count }: { pairId: string; count: number }) {
	const { t } = useTranslation("sync")
	// Counts the reads started.
	const reads = useRef(0)
	const paged = usePagedEntries<ListedConflict>(
		pairId,
		async (offset, limit) => {
			const read = ++reads.current
			const result = await syncApi().conflicts(pairId, offset, limit)

			return result.ok
				? { ok: true, value: { ...result.value, entries: result.value.entries.map(conflict => ({ ...conflict, read })) } }
				: result
		},
		String(count)
	)
	// Each resolved path with the last read started by then: that one and those before it may still list the path, one
	// started later lists it only when it conflicts again.
	const [resolved, setResolved] = useState<ReadonlyMap<string, number>>(() => new Map())
	const [resolving, setResolving] = useState<string | null>(null)
	const [resolvingAll, setResolvingAll] = useState(false)
	const shown = paged.entries.filter(conflict => conflict.read > (resolved.get(conflict.relPath) ?? 0))

	async function resolve(relPath: string, resolution: DesktopSyncResolution): Promise<void> {
		setResolving(relPath)

		const done = await runSyncAction(() => syncApi().resolveConflict(pairId, relPath, resolution))

		setResolving(null)

		if (done !== null) {
			const read = reads.current

			setResolved(previous => new Map(previous).set(relPath, read))

			const message = conflictResolvedToast(resolution, done.value)

			toast.success(message.path === null ? t(message.key) : t(message.key, { path: message.path }))
		}
	}

	return (
		<SettingsGroup
			title={t("issuesConflictsTitle")}
			description={t("issuesConflictsDescription")}
		>
			{shown.map(conflict => (
				<EntryRow
					key={conflict.relPath}
					path={conflict.relPath}
					detail={
						isRootRuleFile(conflict)
							? `${t(conflictDetailKey(conflict))}. ${t("conflictRuleFileHint")}`
							: t(conflictDetailKey(conflict))
					}
				>
					{RESOLUTIONS.filter(resolution => conflict.resolutions.includes(resolution.value)).map(resolution => (
						<Button
							key={resolution.value}
							variant="outline"
							size="sm"
							disabled={resolving !== null || resolvingAll}
							onClick={() => {
								void resolve(conflict.relPath, resolution.value)
							}}
						>
							{t(resolution.key)}
						</Button>
					))}
				</EntryRow>
			))}
			<PagedFooter paged={paged} />
			{count > 1 || resolvingAll ? (
				<ResolveAll
					pairId={pairId}
					count={count}
					busy={resolving !== null}
					allowed={bulkResolutions(shown)}
					onRunning={setResolvingAll}
				/>
			) : null}
		</SettingsGroup>
	)
}

// The paths whose read did not finish: every deletion of the pass waits for them.
function ScanGaps({ held }: { held: DesktopSyncHeldDeletions }) {
	const { t } = useTranslation("sync")
	const more = held.gapsTotal - held.gaps.length

	if (held.gapsTotal === 0) {
		return null
	}

	return (
		<>
			<SettingsBlock className="text-sm font-medium">{t("scanGapsTitle")}</SettingsBlock>
			{held.gaps.map(gap => (
				<EntryRow
					key={gap.relPath}
					path={gap.relPath}
					detail={gap.cause === "unreadable" ? t("scanGapUnreadable", { kind: gap.kind ?? "" }) : t(SCAN_GAP_KEY[gap.cause])}
				/>
			))}
			{more > 0 ? (
				<SettingsBlock className="text-sm text-muted-foreground">{t("scanGapsMore", { count: more })}</SettingsBlock>
			) : null}
		</>
	)
}

function HeldList({ held }: { held: DesktopSyncHeldDeletions }) {
	const { t } = useTranslation("sync")
	const more = held.total - held.entries.length

	return (
		<>
			{held.reason === null ? null : (
				<SettingsBlock className="text-sm text-muted-foreground">{t(HELD_REASON_KEY[held.reason])}</SettingsBlock>
			)}
			{held.entries.map(entry => (
				<ActionEntry
					key={entry.relPath}
					action={entry}
				/>
			))}
			{more > 0 ? <SettingsBlock className="text-sm text-muted-foreground">{t("heldMore", { count: more })}</SettingsBlock> : null}
			<ScanGaps held={held} />
		</>
	)
}

// What the held deletions can be told to do, each with its button, confirmation and the notes it ends with.
const HELD_DECISIONS = {
	approve: {
		label: "heldApprove",
		title: "heldApproveTitle",
		body: "heldApproveBody",
		done: null,
		paused: "heldApprovedPaused",
		destructive: true
	},
	restore: {
		label: "heldRestore",
		title: "heldRestoreTitle",
		body: "heldRestoreBody",
		done: "heldRestored",
		paused: "heldRestoredPaused",
		destructive: false
	}
} as const

type HeldDecision = keyof typeof HELD_DECISIONS

// The deletions the last pass held back, and the approval or restoration of exactly those (the shell's pass token).
// A paused pair runs no pass, so the decision waits for the resume and the same list stays. `outcome`: what became of the
// last decision on what is still held, when it was not carried out whole. Read again in place after each pass, which can
// hold as many for another reason, or others, under another token.
function HeldSection({
	pairId,
	count,
	paused,
	lastSyncedAt,
	outcome
}: {
	pairId: string
	count: number
	paused: boolean
	lastSyncedAt: number | null
	outcome: DesktopSyncDeletionDecision | null
}) {
	const { t } = useTranslation(["sync", "common"])
	const read = useSyncRead(`${pairId}:${String(count)}`, () => syncApi().heldDeletions(pairId), String(lastSyncedAt))
	// The token of the deletions being confirmed; null while no confirmation is open.
	const [confirming, setConfirming] = useState<string | null>(null)
	// Kept while the dialog closes, so its text stays.
	const [choice, setChoice] = useState<HeldDecision>("approve")
	const [deciding, setDeciding] = useState(false)
	// The decision taken while paused, and the token it covers.
	const [decided, setDecided] = useState<{ token: string; decision: HeldDecision } | null>(null)
	const held = read.data
	const token = held?.passToken ?? null
	const waiting = token !== null && decided?.token === token ? decided.decision : null

	// Other deletions than the ones confirmed are held now, or none are known: the confirmation closes, as it would decide
	// on what it was not opened for.
	if (confirming !== null && confirming !== token) {
		setConfirming(null)
	}

	const empty = token === null || held === undefined || held.total === 0 || waiting !== null

	// Decides on the deletions confirmed, never on newer ones: a closing dialog still takes clicks, and by then
	// `confirming` is null.
	async function decide(decision: HeldDecision): Promise<void> {
		const confirmed = confirming

		if (confirmed === null) {
			return
		}

		setDeciding(true)

		const done = await runSyncAction(() =>
			decision === "approve" ? syncApi().approveDeletions(pairId, confirmed) : syncApi().restoreDeletions(pairId, confirmed)
		)

		setDeciding(false)

		if (done === null) {
			return
		}

		setConfirming(null)

		const notes = HELD_DECISIONS[decision]

		if (paused) {
			setDecided({ token: confirmed, decision })
			toast.info(t(notes.paused))

			return
		}

		if (notes.done !== null) {
			toast.success(t(notes.done))
		}

		read.reload()
	}

	return (
		<>
			<SettingsGroup title={t("heldTitle")}>
				{outcome === null ? null : <SettingsBlock className="text-sm">{t(DELETION_DECISION_KEY[outcome])}</SettingsBlock>}
				{held === undefined ? (
					read.error === null ? (
						<SettingsBlock className="flex justify-center">
							<Spinner className="size-5 text-muted-foreground" />
						</SettingsBlock>
					) : (
						<SyncReadError
							error={read.error}
							onRetry={read.reload}
						/>
					)
				) : (
					<HeldList held={held} />
				)}
				<SettingsBlock className="flex flex-wrap items-center justify-end gap-3">
					{waiting === null ? null : <span className="text-sm text-muted-foreground">{t(HELD_DECISIONS[waiting].paused)}</span>}
					<Button
						variant="outline"
						disabled={empty || !canRestoreHeld(held.reason)}
						onClick={() => {
							setChoice("restore")
							setConfirming(token)
						}}
					>
						{t("heldRestore")}
					</Button>
					<Button
						variant="destructive"
						disabled={empty}
						onClick={() => {
							setChoice("approve")
							setConfirming(token)
						}}
					>
						{t("heldApprove")}
					</Button>
				</SettingsBlock>
			</SettingsGroup>
			<ConfirmDialog
				open={confirming !== null}
				pending={deciding}
				title={t(HELD_DECISIONS[choice].title)}
				body={t(HELD_DECISIONS[choice].body, { count: held?.total ?? 0 })}
				confirmLabel={t(HELD_DECISIONS[choice].label)}
				cancelLabel={t("common:cancel")}
				destructive={HELD_DECISIONS[choice].destructive}
				onOpenChange={open => {
					setConfirming(open ? token : null)
				}}
				onConfirm={() => {
					void decide(choice)
				}}
			/>
		</>
	)
}

// Clears every path's failure record; the shell asks for a pass, which tries them all again. Busy until that pass ends.
function RetryAllButton({ pairId }: { pairId: string }) {
	const { t } = useTranslation("sync")
	const [asking, setAsking] = useState(false)
	const retrying = useSyncStore(state => state.overview?.pairs.find(pair => pair.id === pairId)?.retrying ?? false)
	const pending = asking || retrying

	return (
		<Button
			variant="outline"
			size="sm"
			disabled={pending}
			onClick={() => {
				setAsking(true)
				void runSyncAction(() => syncApi().retryAll(pairId)).finally(() => {
					setAsking(false)
				})
			}}
		>
			{pending ? <Spinner data-icon="inline-start" /> : null}
			{t("issuesRetryAll")}
		</Button>
	)
}

// One page after another of unsyncable items; Retry clears an item's failure record so the next pass tries it again.
// `readKey` names the list read; a retried item hides until the next one.
function UnsyncableRows({ pairId, readKey, paged }: { pairId: string; readKey: string; paged: PagedEntries<DesktopSyncUnsyncable> }) {
	const { t } = useTranslation("sync")
	const retried = useHidden(readKey)

	async function retry(relPath: string): Promise<void> {
		const key = readKey

		if ((await runSyncAction(() => syncApi().retryPath(pairId, relPath))) !== null) {
			retried.hide(key, relPath)
		}
	}

	return (
		<>
			{paged.entries
				.filter(entry => !retried.hidden.has(entry.relPath))
				.map(entry => (
					<UnsyncableEntry
						key={entry.relPath}
						entry={entry}
					>
						<Button
							variant="outline"
							size="sm"
							onClick={() => {
								void retry(entry.relPath)
							}}
						>
							{t("unsyncableRetry")}
						</Button>
					</UnsyncableEntry>
				))}
			<PagedFooter paged={paged} />
			<SettingsBlock className="flex justify-end">
				<RetryAllButton pairId={pairId} />
			</SettingsBlock>
		</>
	)
}

// Unsyncable items as the last pass this run saw reported them; without one, from a dry run. Read again in place
// after each pass, whose report replaces the last.
function UnsyncableSection({ pairId, count, lastSyncedAt }: { pairId: string; count: number; lastSyncedAt: number | null }) {
	const { t } = useTranslation("sync")
	const key = `${pairId}:${String(count)}`
	const pass = String(lastSyncedAt)
	// The pass a report was missing for.
	const [unreported, setUnreported] = useState<string | null>(null)
	const missing = unreported === `${key}:${pass}`
	const paged = usePagedEntries<DesktopSyncUnsyncable>(
		missing ? null : key,
		async (offset, limit) => {
			const result = await syncApi().unsyncablePaths(pairId, offset, limit)

			if (!result.ok) {
				return result
			}

			if (result.value === null) {
				setUnreported(`${key}:${pass}`)

				return { ok: true, value: { total: 0, entries: [] } }
			}

			return { ok: true, value: result.value }
		},
		pass
	)

	return (
		<SettingsGroup title={t("unsyncableTitle")}>
			{missing ? (
				<PlannedEntries
					pairId={pairId}
					readKey={key}
					list="unsyncable"
					pick={page => (page.list === "unsyncable" ? page.entries : [])}
				>
					{(planned, planId) => (
						<UnsyncableRows
							pairId={pairId}
							readKey={planId}
							paged={planned}
						/>
					)}
				</PlannedEntries>
			) : (
				<UnsyncableRows
					pairId={pairId}
					readKey={`${key}:${paged.version}`}
					paged={paged}
				/>
			)}
		</SettingsGroup>
	)
}

// Tells how a retry went once its pass ended, while the tab shows: once per retry, also one whose run the page never saw
// (the overview pushes at most a few times a second). An outcome already there when the tab showed the pair is no news.
// One that ended without a pass (a pause, the watch stopped) has no outcome, and says nothing of what is left.
function useRetryOutcome(pairId: string, retryId: number, outcome: DesktopSyncRetryOutcome | null): void {
	const { t } = useTranslation("sync")
	// The pair shown and its last retry told, or there when it showed; null for none.
	const told = useRef<{ pairId: string; retryId: number | null } | null>(null)

	const follow = useEffectEvent(() => {
		if (told.current?.pairId !== pairId) {
			told.current = { pairId, retryId: outcome === null ? null : retryId }

			return
		}

		if (outcome === null || told.current.retryId === retryId) {
			return
		}

		told.current = { pairId, retryId }

		switch (outcome) {
			case "resolved":
				toast.success(t("retryResolved"))

				break

			case "remaining":
				toast.warning(t("retryRemaining"))

				break

			case "failed":
				toast.error(t("retryFailed"))

				break
		}
	})

	useEffect(() => {
		follow()
	}, [pairId, retryId, outcome])
}

// What the engine remembers is wrong with the pair, the cause in a few words and the engine's own. Pages of different
// revisions do not add up to the list: read again in place whenever the overview's revision changes, and whenever a page
// is of another revision than the first page read with it, under that page's.
function ProblemsSection({ pairId, revision }: { pairId: string; revision: string | null }) {
	const { t } = useTranslation(["sync", "common"])
	const [copying, setCopying] = useState(false)
	// Whether the engine has more than it keeps of the pair, as the last page read said.
	const [more, setMore] = useState(false)
	// A revision a page found that the overview had not told yet, with the overview's then and the version the list is
	// read under for it: it gives way to the overview's next unless that tells the same revision.
	const [found, setFound] = useState<{ overview: string | null; read: string; version: string } | null>(null)
	// The revision of the first page of what is read now.
	const first = useRef<string | null>(null)
	// Counts the reads: only the last one started is the list's, as the list drops the result of any read before it.
	const reads = useRef(0)
	// Counts the times the list was read again under a revision it was already read under.
	const rereads = useRef(0)
	const applies = found !== null && (found.overview === revision || found.read === revision)
	const readRevision = applies ? found.read : (revision ?? "")
	const paged = usePagedEntries<DesktopSyncProblem>(
		pairId,
		async (offset, limit) => {
			const call = ++reads.current
			const read = await syncApi().problems(pairId, offset, limit)

			// A read started since: this one is dropped, and its first page is not the one read with the next pages.
			if (!read.ok || call !== reads.current) {
				return read
			}

			setMore(read.value.more)

			if (offset === 0) {
				first.current = read.value.revision
			} else if (read.value.revision !== first.current) {
				// Not the rest of the pages read before it: none of it is shown, and the list is read again from the start.
				// Under the revision it is read under already, only a version of its own reads it again.
				const version =
					read.value.revision === readRevision ? `${read.value.revision}#${String(++rereads.current)}` : read.value.revision

				setFound({ overview: revision, read: read.value.revision, version })

				return { ok: true, value: { ...read.value, entries: [] } }
			}

			return read
		},
		applies ? found.version : (revision ?? "")
	)

	// Up to the first 1000, the pages not shown yet too, in one read so the lines are of one revision. None left by
	// then leaves the clipboard alone.
	async function copy(): Promise<void> {
		const read = await runSyncAction(() => syncApi().problems(pairId, 0, DESKTOP_SYNC_PROBLEMS_KEPT))

		if (read !== null && read.value.entries.length > 0) {
			await copyText(
				read.value.entries.map(problem => `${problemPath(problem.relPath)}: ${problem.detail}`).join("\n"),
				t("problemsCopied")
			)
		}
	}

	return (
		<SettingsGroup title={t("problemsTitle")}>
			{paged.entries.map((problem, index) => (
				<ProblemEntry
					key={index}
					problem={problem}
				/>
			))}
			<PagedFooter paged={paged} />
			{more && !paged.hasMore ? <SettingsBlock className="text-sm text-muted-foreground">{t("problemsMore")}</SettingsBlock> : null}
			<SettingsBlock className="flex flex-wrap justify-end gap-2">
				<Button
					variant="outline"
					size="sm"
					disabled={copying || paged.entries.length === 0}
					onClick={() => {
						setCopying(true)
						void copy().finally(() => {
							setCopying(false)
						})
					}}
				>
					{t("problemsCopy")}
				</Button>
				<RetryAllButton pairId={pairId} />
			</SettingsBlock>
		</SettingsGroup>
	)
}

function LastError({
	lastError,
	halted,
	refused
}: {
	lastError: string | null
	halted: DesktopSyncHalt | null
	refused: DesktopSyncRefusal | null
}) {
	const { t } = useTranslation("sync")

	return (
		<SettingsGroup title={t("issuesLastError")}>
			{halted === null ? null : <SettingsBlock className="text-sm">{t(HALT_KEY[halted])}</SettingsBlock>}
			{refused === null ? null : (
				<SettingsBlock className="text-sm">
					{t("issuesRefused")} {t(REFUSAL_KEY[refused])}
				</SettingsBlock>
			)}
			{lastError === null ? null : (
				<SettingsBlock className="font-mono text-xs break-words whitespace-pre-wrap select-text">{lastError}</SettingsBlock>
			)}
		</SettingsGroup>
	)
}

// What the pair needs the user for: the last error (and why a pass held back or was refused), problems, conflicts, held
// deletions with what held them, unsyncable items; below them the skipped symlinks, which are none. Each section
// reads its list only while its count says there is something to list.
export function IssuesTab({ pairId }: { pairId: string }) {
	const { t } = useTranslation("sync")
	const issues = useSyncStore(
		useShallow(state => {
			const pair = state.overview?.pairs.find(candidate => candidate.id === pairId)

			return {
				conflicts: pair?.issues.conflicts ?? 0,
				heldDeletions: pair?.issues.heldDeletions ?? 0,
				unsyncable: pair?.issues.unsyncable ?? 0,
				skippedSymlinks: pair?.issues.skippedSymlinks ?? 0,
				failed: pair?.issues.failed ?? 0,
				lastError: pair?.lastError ?? null,
				halted: pair?.halted ?? null,
				refused: pair?.refused ?? null,
				deletionDecision: pair?.deletionDecision ?? null,
				paused: pair?.paused ?? false,
				lastSyncedAt: pair?.lastSyncedAt ?? null,
				retryId: pair?.retryId ?? 0,
				retryOutcome: pair?.retryOutcome ?? null,
				problemsRevision: pair?.problemsRevision ?? null
			}
		})
	)

	useRetryOutcome(pairId, issues.retryId, issues.retryOutcome)

	const skipped =
		issues.skippedSymlinks > 0 ? (
			<SkippedSymlinksSection
				pairId={pairId}
				count={issues.skippedSymlinks}
				lastSyncedAt={issues.lastSyncedAt}
			/>
		) : null

	if (
		issues.conflicts + issues.heldDeletions + issues.unsyncable + issues.failed === 0 &&
		issues.lastError === null &&
		issues.halted === null &&
		issues.refused === null
	) {
		const empty = (
			<EmptyMessage
				icon={CircleCheckIcon}
				title={t("issuesEmptyTitle")}
				description={t("issuesEmptyDescription")}
			/>
		)

		return skipped === null ? (
			empty
		) : (
			<div className="flex flex-col gap-8">
				{empty}
				{skipped}
			</div>
		)
	}

	return (
		<div className="flex flex-col gap-8">
			{issues.lastError === null && issues.halted === null && issues.refused === null ? null : (
				<LastError
					lastError={issues.lastError}
					halted={issues.halted}
					refused={issues.refused}
				/>
			)}
			{issues.failed > 0 ? (
				<ProblemsSection
					key={pairId}
					pairId={pairId}
					revision={issues.problemsRevision}
				/>
			) : null}
			{issues.conflicts > 0 ? (
				<ConflictsSection
					key={pairId}
					pairId={pairId}
					count={issues.conflicts}
				/>
			) : null}
			{issues.heldDeletions > 0 ? (
				<HeldSection
					pairId={pairId}
					count={issues.heldDeletions}
					paused={issues.paused}
					lastSyncedAt={issues.lastSyncedAt}
					outcome={issues.deletionDecision}
				/>
			) : null}
			{issues.unsyncable > 0 ? (
				<UnsyncableSection
					pairId={pairId}
					count={issues.unsyncable}
					lastSyncedAt={issues.lastSyncedAt}
				/>
			) : null}
			{skipped}
		</div>
	)
}
