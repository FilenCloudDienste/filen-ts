import { savePortAnnounced, savePortReader } from "@filen/shared/savePort"
import type { PdfMemoryProfile } from "@filen/office/core/pdfedit"
import type { RedactionFailure, RedactionManifest } from "@filen/office/core/pdfedit/redactVerify"
import {
	createSyncRangeBuffer,
	type PdfAfterSave,
	type PdfSaveBegun,
	type PdfSaveCheck,
	type PdfSaveEnded,
	type PdfSaveExpectation,
	type PdfSaveProtection
} from "@filen/office/dom/pdfedit"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { SaveResult } from "@filen/office/dom/presentation"
import { BLOCK_BYTES } from "@filen/shared/videos"
import type { DriveItem } from "@/features/drive/lib/item"
import { editedSaveTimes, SaveRefusedError, type PresentationSaveEdits } from "@/features/drive/lib/previewSave.logic"
import type { PdfEngine } from "@/features/pdf/session/engineWorker"
import type { PdfSignedSaveJob } from "@/features/pdf/signing/signDocument"
import type { ActionOutcome } from "@/lib/actions/outcome"
import type { PreviewKey } from "@/lib/i18n"
import { log } from "@/lib/log"

// A PDF save from the page's side. The engine writes the document into its heap (planned first: incremental only for
// a signed document whose signers allowed every change, else a full rewrite; refused over the memory budget), a second
// short-lived engine checks the written file by reading it from that heap (pages, revisions, encryption), and only then
// do its bytes stream to the upload, over a save port with their exact size. The engine holds the written file until
// the save ends: as a new version (the session goes on, its history kept; or on the written file opened in place where
// the old version will not stay readable; or in a fresh engine when the heap grew past its threshold), as a copy, or
// not at all (nothing changes). Every save ends, whatever fails on its way (the engine refuses changes until then), and
// holds the editor's changes meanwhile (deps.hold), which run once it ended. An interrupted upload never counts as
// saved.

// A written file opened in place on the engine's heap only up to this size; a larger one is read again from the drive.
export const PDF_ADOPT_MAX_BYTES = 64 * 1024 * 1024

export interface PdfSaveDeps {
	readonly engine: PdfEngine
	readonly session: PdfEditSessionModel
	readonly memory: PdfMemoryProfile
	// The size of the document's file (a draft of extracted pages: its own, not the PDF it came from), which the save's
	// memory budget plans from.
	readonly fileBytes: number
	// The password the document was opened with (the verifying engine opens the written file with it).
	readonly password: string | undefined
	// Opens a verifying engine on a channel (engineWorker openPdfEngineOnChannel).
	readonly openVerifier: (
		channel: { buffer: SharedArrayBuffer; port: MessagePort; length: number },
		password: string | undefined
	) => Promise<PdfEngine>
	// The account keeps earlier versions (an old version stays readable after a save); false when not known (the
	// session then never relies on the old version staying readable).
	readonly versioning: () => boolean
	// After a new version: the heap is past its threshold, so the session moves to a fresh engine on `saved`; false when
	// that engine did not open (the editor says so and offers to try again).
	readonly needsRespawn: (heapBytes: number) => boolean
	readonly respawn: (saved: DriveItem) => Promise<boolean>
	// Holds the editor's changes from the start of a save until the returned release (PdfEditSwap.hold).
	readonly hold: () => () => void
	// Waits for the changes already running as the hold was taken, so the save writes them. False when the save cannot go
	// on: one of them takes as long as the user does, or the editor went meanwhile.
	readonly settled: () => Promise<boolean>
	// The history started again (the user is told).
	readonly onHistoryReset: () => void
	// Asked before a save that invalidates `count` signatures; false cancels it. Without it such a save is refused.
	readonly confirmInvalidation?: (count: number) => Promise<boolean>
	// A new version was written with new protection: the password that opens it now (its owner password), undefined
	// when it has none.
	readonly onProtected?: (password: string | undefined) => void
	// A new version was written whose changes since the last save removed content (deleted pages, redacted, cropped-away
	// or replaced content), and the account keeps earlier versions (they still hold it): the user is offered deleting
	// them. `readsReplaced`: the session still reads the file the save replaced, so it moves to `saved` before that one is
	// deleted. Called under the save's hold (one taken here keeps changes waiting past the save).
	readonly onEarlierVersions?: (saved: DriveItem, readsReplaced: boolean) => void
}

// A redacted file that failed the redaction check: nothing was uploaded. `failure` says what remained.
export class PdfRedactionRefusedError extends SaveRefusedError {
	readonly failure: RedactionFailure

	constructor(failure: RedactionFailure) {
		super("previewPdfSaveVerifyFailed", { silent: true })
		this.name = "PdfRedactionRefusedError"
		this.failure = failure
	}
}

// The password a written file opens with: its new owner password, none once its protection was removed, else the
// document's own.
function openingPassword(protection: PdfSaveProtection, password: string | undefined): string | undefined {
	return protection.kind === "new" ? protection.ownerPassword : protection.kind === "none" ? undefined : password
}

function refusalKey(reason: Extract<PdfSaveBegun, { status: "refused" }>["reason"]): PreviewKey {
	switch (reason) {
		case "overBudget":
			return "previewPdfOverBudget"
		case "poisoned":
			return "previewPdfPoisoned"
		case "invalidatesSignatures":
			return "previewPdfToolSigned"
	}
}

// Writes the document into the engine's heap and has a second engine check it. Throws SaveRefusedError (the save
// ended, nothing was uploaded) when it was refused or failed the check.
async function writeAndCheck(deps: PdfSaveDeps, inputBytes: number): Promise<Extract<PdfSaveBegun, { status: "written" }>> {
	const { client } = deps.engine
	const state = deps.session.getSnapshot().state
	const begin = (invalidateConfirmed: boolean) => client.call("saveBegin", { inputBytes, memory: deps.memory, invalidateConfirmed })
	let begun = await begin(false)

	// A rewrite that breaks signatures happens only once the user agreed.
	if (begun.status === "refused" && begun.reason === "invalidatesSignatures" && deps.confirmInvalidation !== undefined) {
		if (!(await deps.confirmInvalidation(begun.plan.invalidates.length)))
			throw new SaveRefusedError("previewPdfSaveFailed", { silent: true })

		begun = await begin(true)
	}

	if (begun.status === "refused") throw new SaveRefusedError(refusalKey(begun.reason))

	const redaction = begun.redaction

	await checkWritten(
		deps,
		begun.size,
		{ pageCount: state.pageCount, versions: begun.versions, encryption: begun.encryption, protection: begun.protection },
		openingPassword(begun.protection, deps.password),
		redaction === null ? undefined : verifier => redactionCheck(verifier, redaction)
	)

	return begun
}

// What the steps redacted, checked in the verifying engine (after checkSaved: it changes the document in memory).
async function redactionCheck(verifier: PdfEngine, manifest: RedactionManifest): Promise<HeldOutputCheck> {
	const verdict = await verifier.client.call("verifyRedaction", { manifest })

	return verdict.ok ? { ok: true } : { ok: false, redaction: verdict.failure }
}

// The written file checked (checkHeldOutput, with `more` on top); a file that fails is dropped, the save ended, and
// nothing is uploaded.
async function checkWritten(
	deps: PdfSaveDeps,
	size: number,
	expected: PdfSaveExpectation,
	password: string | undefined,
	more?: (verifier: PdfEngine) => Promise<HeldOutputCheck>
): Promise<void> {
	const check = await checkHeldOutput(deps.engine.client, deps.openVerifier, password, size, expected, more)

	if (!check.ok) {
		log.warn(
			"pdf",
			"the written file failed its check",
			"redaction" in check ? { redaction: check.redaction } : { reason: check.reason }
		)
		await endQuietly(deps, "failed")

		throw "redaction" in check ? new PdfRedactionRefusedError(check.redaction) : new SaveRefusedError("previewPdfSaveVerifyFailed")
	}
}

// What a check of a held file found: a failed redaction check says what remained.
export type HeldOutputCheck = PdfSaveCheck | { readonly ok: false; readonly redaction: RedactionFailure }

// The file an engine holds (a save's output, a new file of pages) checked by a second, short-lived engine reading it
// from the first one's heap, opened with `password`: pages, revisions and encryption, then `more` (what a redaction
// removed, a new signature).
export async function checkHeldOutput(
	client: Pick<PdfEngine["client"], "call">,
	openVerifier: PdfSaveDeps["openVerifier"],
	password: string | undefined,
	size: number,
	expected: PdfSaveExpectation,
	more?: (verifier: PdfEngine) => Promise<HeldOutputCheck>
): Promise<HeldOutputCheck> {
	return serveHeldOutput(client, size)
		.then(channel => openVerifier(channel, password))
		.then(async (verifier): Promise<HeldOutputCheck> => {
			try {
				const saved = await verifier.client.call("checkSaved", expected)

				return !saved.ok || more === undefined ? saved : await more(verifier)
			} finally {
				void verifier.close()
			}
		})
		.catch((error: unknown) => ({ ok: false as const, reason: error instanceof Error ? error.message : String(error) }))
}

// The file an engine holds served to another engine over a new sync range channel (the reading engine takes it).
export async function serveHeldOutput(
	client: Pick<PdfEngine["client"], "call">,
	size: number
): Promise<{ buffer: SharedArrayBuffer; port: MessagePort; length: number }> {
	const buffer = createSyncRangeBuffer(8, BLOCK_BYTES)
	const channel = new MessageChannel()

	await client.call("serveOutput", { buffer, port: channel.port1 }, [channel.port1])

	return { buffer, port: channel.port2, length: size }
}

// Sessions whose history a save started again on the file it wrote: the document and that history are the engine's own
// from then on, and nothing of them is read from the drive.
const offDrive = new WeakSet<PdfEditSessionModel>()

async function end(deps: PdfSaveDeps, outcome: "saved" | "copied" | "failed", next: PdfAfterSave): Promise<PdfSaveEnded> {
	const ended = await deps.engine.client.call("saveEnd", { outcome, next })

	deps.session.saved(ended)

	if (ended.history === "reset") offDrive.add(deps.session)

	return ended
}

// Ends a save that did not make the file (or made a copy), whatever else failed: the engine lets go of the written
// file and takes changes again. A failure to say so (the engine went) is logged; nothing else depends on it.
async function endQuietly(deps: PdfSaveDeps, outcome: "copied" | "failed"): Promise<void> {
	await end(deps, outcome, "continue").catch((error: unknown) => {
		log.warn("pdf", "ending a save failed", { error })
	})
}

// The written file and the edits held until `run` settles, however it does (release once, at the end). Changes already
// running end first: the engine refuses their next request once the save began.
async function holding<T>(deps: PdfSaveDeps, run: (release: () => void) => Promise<T>): Promise<T> {
	const release = deps.hold()

	try {
		if (!(await deps.settled())) throw new SaveRefusedError("previewPdfSaveFailed")

		return await run(release)
	} catch (error) {
		release()

		throw error
	}
}

// Streams the held file to an upload over a new channel; resolves whether the upload made the file. `port` is the
// upload's end.
function stream(deps: PdfSaveDeps): HeldOutputStream {
	return streamHeldOutput(deps.engine.client)
}

export interface HeldOutputStream {
	readonly port: MessagePort
	readonly announced: Promise<boolean>
	readonly uploaded: Promise<boolean>
}

// The file an engine holds streamed to an upload over a new channel; `port` is the upload's end.
export function streamHeldOutput(client: Pick<PdfEngine["client"], "call">): HeldOutputStream {
	const channel = new MessageChannel()
	const announced = savePortAnnounced(channel.port2)
	const uploaded = client.call("writeOutput", { port: channel.port1 }, [channel.port1]).then(
		written => written.uploaded,
		() => false
	)

	return { port: channel.port2, announced, uploaded }
}

// The file an engine holds, uploaded by `write` once the engine announced the stream. `made`: `write` answered a
// success and the engine's stream then completed (its answer is awaited only then: a write that never read the port
// would leave it pending). Otherwise the engine's write, which holds every other request until the upload settles, is
// told on this end of the port (a write that failed may never have read it; one that handed it on leaves nothing to
// tell here), so the engine always comes free. Never throws: a `write` that threw comes back in `written`.
export async function uploadHeldOutput<T extends { readonly outcome: ActionOutcome<DriveItem> } | null>(
	client: Pick<PdfEngine["client"], "call">,
	write: (port: MessagePort) => Promise<T>
): Promise<{
	readonly written: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }
	readonly made: boolean
}> {
	const upload = streamHeldOutput(client)
	const written = await upload.announced
		.then(() => write(upload.port))
		.then(
			value => ({ ok: true as const, value }),
			(error: unknown) => ({ ok: false as const, error })
		)
	const made = written.ok && written.value?.outcome.status === "success" && (await upload.uploaded)

	if (!made) savePortReader(upload.port, { inFlight: 1 }).abort("upload")

	return { written, made }
}

// Save: a new version of `item`, for the preview overlay's port save (PresentationSaveEdits, with the exact size and the
// edited file's times). `adopt`: the session goes on on the written file where it fits (a signing follows, which
// appends to the saved file).
export function savePdfVersion(deps: PdfSaveDeps, item: DriveItem, adopt = false): Promise<PresentationSaveEdits> {
	return holding(deps, async release => {
		const begun = await writeAndCheck(deps, deps.fileBytes)
		const upload = stream(deps)
		const result: Promise<SaveResult> = upload.uploaded.then(async uploaded => {
			if (uploaded) return { kind: "written", bytes: begun.size, revision: 0, notices: [] }

			await endQuietly(deps, "failed")
			release()

			return { kind: "refused", reason: "failed" }
		})

		return {
			kind: "port",
			port: upload.port,
			announced: upload.announced,
			result,
			size: begun.size,
			times: editedSaveTimes(item, Date.now()),
			commit: saved => commitVersion(deps, saved, begun, adopt).finally(release),
			abandon: () => endQuietly(deps, "failed").finally(release)
		}
	})
}

// A new version made: the session goes on as the account's versions allow (see savePdfVersion).
async function commitVersion(
	deps: PdfSaveDeps,
	saved: DriveItem,
	begun: Extract<PdfSaveBegun, { status: "written" }>,
	adopt: boolean
): Promise<{ readonly dirty: boolean }> {
	// Without earlier versions the file just replaced may go: the session moves onto the written one.
	const keepsOld = deps.versioning()
	const next: PdfAfterSave = (keepsOld && !adopt) || begun.size > PDF_ADOPT_MAX_BYTES ? "continue" : "adopt"
	const ended = await end(deps, "saved", next)
	// Asked to go on on the written file, too large to open in place: a fresh engine reads it (a history started again is
	// on it already).
	const adoptsByRespawn = adopt && next === "continue" && ended.history !== "reset"

	// The file opens with its new passwords from now on (a respawn reads it with them).
	if (begun.protection.kind !== "keep") deps.onProtected?.(openingPassword(begun.protection, undefined))

	const respawns = (!keepsOld && next === "continue") || adoptsByRespawn || deps.needsRespawn(ended.heapBytes)

	if (respawns) {
		if (await deps.respawn(saved)) deps.onHistoryReset()
	} else if (ended.history === "reset") deps.onHistoryReset()

	// Earlier versions still hold what this one removed.
	if (begun.removesContent && keepsOld) deps.onEarlierVersions?.(saved, !respawns && !offDrive.has(deps.session))

	return { dirty: deps.session.getSnapshot().state.dirty }
}

// Save as copy: the edited document as a new file (the document itself stays unsaved). `write` uploads the stream as
// the copy beside the PDF (editedCopy.ts writeEditedCopy).
export function savePdfCopy(
	deps: PdfSaveDeps,
	write: (content: {
		readonly port: MessagePort
		readonly size: number
	}) => Promise<{ outcome: ActionOutcome<DriveItem>; name: string } | null>
): Promise<{ outcome: ActionOutcome<DriveItem>; name: string } | null> {
	return holding(deps, async release => {
		const begun = await writeAndCheck(deps, deps.fileBytes)
		const { written, made } = await uploadHeldOutput(deps.engine.client, port => write({ port, size: begun.size }))

		await endQuietly(deps, made ? "copied" : "failed")
		release()

		if (!written.ok) throw written.error

		return written.value
	})
}

// The engine's digests answered by the signer worker, over a channel the signing save holds: the caller keeps its end
// here until the signing settles, then closes it.
function signerChannel(job: PdfSignedSaveJob): { readonly port: MessagePort; close(): void } {
	const channel = new MessageChannel()

	channel.port2.onmessage = (event: MessageEvent<{ readonly digest: Uint8Array }>) => {
		void job.signer.sign(event.data.digest).then(
			cms => {
				channel.port2.postMessage({ cms }, [cms.buffer])
			},
			(error: unknown) => {
				channel.port2.postMessage({ error: error instanceof Error ? error.message : String(error) })
			}
		)
	}

	return {
		port: channel.port1,
		close: () => {
			channel.port2.close()
		}
	}
}

// The last segment of a field's name: its own name (/T), as pdf.js reports a signature.
function partialName(field: string): string {
	return field.slice(field.lastIndexOf(".") + 1)
}

// Save, signing the placed signature as its last step (signBegin): the signer worker makes the CMS and is terminated as
// soon as it did; the written file is checked like any save, and the new signature must read "unchanged since signing"
// to our verifier (cross-checked against the signatures already known) before it is uploaded. Kept, the session goes
// on on the signed file, its history starting there (a step back past a signing would bring back its placeholder).
export function signPdfVersion(deps: PdfSaveDeps, item: DriveItem, job: PdfSignedSaveJob): Promise<PresentationSaveEdits> {
	return holding(deps, release => signedVersion(deps, item, job, release))
}

async function signedVersion(
	deps: PdfSaveDeps,
	item: DriveItem,
	job: PdfSignedSaveJob,
	release: () => void
): Promise<PresentationSaveEdits> {
	const signer = signerChannel(job)
	const begun = await deps.engine.client
		.call("signBegin", { inputBytes: deps.fileBytes, memory: deps.memory, digest: job.digest, signer: signer.port }, [signer.port])
		.finally(() => {
			signer.close()
			job.signer.terminate()
		})

	if (begun.status === "refused") throw new SaveRefusedError("previewPdfOverBudget")

	// Held from here: a failure before the check ends the save too.
	const known = await job.hints().catch(async (error: unknown) => {
		await endQuietly(deps, "failed")

		throw error
	})
	const hints = [...(known ?? []), { name: partialName(begun.field), byteRange: begun.byteRange }]

	const state = deps.session.getSnapshot().state

	await checkWritten(
		deps,
		begun.size,
		{ pageCount: state.pageCount, versions: begun.versions, encryption: state.encryption.method },
		deps.password,
		async verifier => {
			const report = await verifier.client.call("verifySignatures", { fields: hints })
			const signature = report.signatures.find(entry => entry.field === begun.field)

			return signature?.state === "unchanged"
				? { ok: true }
				: { ok: false, reason: `the new signature is ${signature?.state ?? "missing"}` }
		}
	)

	const upload = stream(deps)
	const result: Promise<SaveResult> = upload.uploaded.then(async uploaded => {
		if (uploaded) return { kind: "written", bytes: begun.size, revision: 0, notices: [] }

		await endQuietly(deps, "failed")
		release()

		return { kind: "refused", reason: "failed" }
	})

	return {
		kind: "port",
		port: upload.port,
		announced: upload.announced,
		result,
		size: begun.size,
		times: editedSaveTimes(item, Date.now()),
		commit: saved => commitSigned(deps, saved).finally(release),
		abandon: () => endQuietly(deps, "failed").finally(release)
	}
}

async function commitSigned(deps: PdfSaveDeps, saved: DriveItem): Promise<{ readonly dirty: boolean }> {
	const ended = await end(deps, "saved", "adopt")
	const reopened = !deps.needsRespawn(ended.heapBytes) || (await deps.respawn(saved))

	if (reopened) deps.onHistoryReset()

	return { dirty: deps.session.getSnapshot().state.dirty }
}
