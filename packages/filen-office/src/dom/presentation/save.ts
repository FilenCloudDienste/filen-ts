import { partsNamed } from "./detailParts"
import { mediaDropped } from "../../core/presentation/restoredMedia"
import { deckOutline, refusedEdits, type DeckOutline, type RefusedEdits } from "./refusedEdits"
import {
	chunksSource,
	crc32,
	joinBytes,
	partKey,
	type ByteSink,
	type ByteSource,
	type Slicing,
	type WriteZipReport,
	type ZipArchive,
	writeZip
} from "../../core/opc/index"
import type { DeckChanges } from "../../core/presentation/edit/apply"
import {
	PresentationError,
	type Deck,
	type Format,
	type PresentationRefusal,
	type Refused,
	type SourceRef
} from "../../core/presentation/model"
import { resolvePath, structuralPath, visitSources } from "../../core/pptx/sourcePath"
import { isRawPart } from "../../core/presentation/edit/ops"
import type { OdpSaveSource } from "../../core/odp/write/splice"
import { addedBytes, IN_MEMORY_LIMIT } from "../../core/pptx/write/save"
import { sealInto } from "../../core/pptx/write/seal"
import type { PptxSaveOptions, PptxSnapshot, PptxSource, SpliceWriter } from "../../core/pptx/write/types"
import type { XmlDocument } from "../../core/xml/index"
import type { CallContext, EngineSession, OpenedPackage } from "./engine"
import type { DriveFileRef, PortLike, PresentationNotice, SaveResult } from "./protocol"
import { layoutEditedDiagrams } from "./engine/smartart"
import { commitInsertedWrites, insertedWrites, type InsertedWrites } from "./media"
import { authoredEntries, commitAuthoredEntries, prunePlan } from "./prune"
import { noteSnapshotFrames, type DeckSnapshot } from "../../core/presentation/edit/apply/smartart"
import type { DeckHistory } from "../../core/presentation/edit/history"
import { holdDeckParts, releasedDeckParts } from "../../core/pptx/write/parts"
import {
	clearTimer,
	SavePortAbortedError,
	savePortWriter,
	setTimer,
	type SavePortAbortReason,
	type SavePortEnd,
	type SavePortWriter
} from "@filen/shared/savePort"

// Saving a session: the snapshot of the changed parts at revision R, taken while commands wait; the package the
// format's writer makes (with its second proof gate: a package up to the in-memory limit checked whole before a byte
// leaves, a larger one streamed with every copy and new entry checked before its central directory) written to the
// save port (@filen/shared/savePort); the upload allowed to end only once the writer finished; and the rebase that makes the saved
// file the session's base source, so a drive with versioning off (which deletes the old version) never leaves the
// session reading a file that is gone.
//
// A package whose source and added parts are up to IN_MEMORY_LIMIT together (the writers' own bound: they hold such a one
// whole anyway) is kept as it goes out, so the rebase reads it from memory with no download; a larger one (a big medium
// inserted into a small deck) is streamed and read from the saved file. An encrypted one is zipped in memory and sealed
// (its container needs the sealed size up front), its zip kept the same way.

// Progress events at most this often (bytes sent).
const PROGRESS_STEP = 4 * 1024 * 1024

// A password chosen, changed or removed (setPassword) that no saved file holds yet, by deck: the change's number,
// which the save writing it carries to its commit. Such a deck saves even with no edit, its package copied whole.
const passwordChanges = new WeakMap<Deck, number>()
// The deck's last password change, kept after the file holds it: a package sealed under another one is not resent.
const protections = new WeakMap<Deck, number>()
let passwordChangeCount = 0

export function markPasswordChanged(session: EngineSession): void {
	passwordChanges.set(session.deck, ++passwordChangeCount)
	protections.set(session.deck, passwordChangeCount)

	// A package kept for a retry was sealed for the protection before.
	const saves = sessions.get(session)

	if (saves !== undefined) saves.retained = undefined
}

// The deck's password changed since its file was last saved.
export function passwordPending(deck: Deck): boolean {
	return passwordChanges.has(deck)
}

// The deck's history as the save needs it (the edit capability binds it, bindSaveHistory).
export interface SaveHistory {
	readonly revision: number
	// The current state differs from the saved one.
	readonly dirty: boolean
	// The net bytes dirty against the saved state, estimated (absent: unknown).
	readonly dirtyBytes?: number
	// The net changes against the saved state, recomputed.
	changes(): DeckChanges
	// The state a save starts from; committed when the save lands, abandoned when it does not.
	savePoint(): { readonly revision: number }
	commit(point: { readonly revision: number }): void
	abandon(point: { readonly revision: number }): void
	// Reverts the ops whose net effect touches these parts (the writer's own check refused them), answering how many
	// steps were reverted; with `edits`, only the steps that change what the check named (one shape's fill, its text…).
	// Absent: nothing is reverted and the save is only refused.
	revert?(parts: ReadonlySet<string>, edits?: RefusedEdits): Promise<number>
	// Takes back, before the snapshot, what the deck holds that the user has not made yet (notes started, nothing
	// typed): the file never holds it.
	settle?(): void
	// The session moved onto the file a save made: what an undo put back while it was on its way reads from there on.
	landed?(): void
	// The edit engine's history itself (what its steps hold, for the prune: prune.ts prunePlan).
	readonly steps?: DeckHistory
}

const histories = new WeakMap<Deck, SaveHistory>()
// The diagram damage each deck's source file had when the session opened it (read on its first save, before any write).
const sourceDamage = new WeakMap<Deck, Promise<ReadonlySet<string>>>()

// Called by the edit capability when it makes the deck's history.
export function bindSaveHistory(deck: Deck, history: SaveHistory): void {
	histories.set(deck, history)
}

export function saveHistoryOf(deck: Deck): SaveHistory | undefined {
	return histories.get(deck)
}

const turns = new WeakMap<Deck, Promise<unknown>>()
// Turns asked for and not yet ended, by deck.
const queued = new WeakMap<Deck, number>()

// Runs `task` when every earlier turn of the deck has ended: commands (the edit capability) and a save's snapshot
// take turns, so a snapshot never interleaves with an op.
export function deckTurn<T>(deck: Deck, task: () => Promise<T>): Promise<T> {
	const before = turns.get(deck) ?? Promise.resolve()
	const landed = (): Promise<void> | undefined => landings.get(deck)
	const run = before.then(landed, landed).then(task, task)
	const done = (): void => {
		queued.set(deck, (queued.get(deck) ?? 1) - 1)
	}

	queued.set(deck, (queued.get(deck) ?? 0) + 1)
	run.then(done, done)

	turns.set(
		deck,
		run.then(
			() => undefined,
			() => undefined
		)
	)

	return run
}

// A source a host may serve remotely (the web's range port): beginCopies() starts a pass of a save's checked reads in
// file order, which the host may serve from aligned blocks it fetches once each; end() drops them and answers the
// bytes the pass downloaded. close() lets go of a source made but never read (the saved file's port of a save kept in
// memory), so the host's serving side shuts down at once.
export interface CopyPass {
	end(): number
}

export interface RemoteByteSource extends ByteSource {
	beginCopies?(): CopyPass
	close?(): void
	// A read for media (a stored medium's range, an index build's input) through the host's own small cache, so a
	// medium's blocks never evict the deck's.
	readMedia?(offset: number, length: number): Promise<Uint8Array>
}

// Where a retired source's reads go: the same bytes in the saved file (a copied entry moved, its bytes did not), or
// undefined when they are not there (a rewritten entry: the offsets were the old file's).
type Relocate = (offset: number, length: number) => { readonly source: ByteSource; readonly offset: number } | undefined

// A base source a save can hold and a rebase retires: reads wait while it is held (the upload has ended and the old
// file may be going); once retired, a read of a copied entry is served from the saved file and any other is refused
// as stale.
interface SourceGate {
	held: Promise<void> | undefined
	release: (() => void) | undefined
	retired: boolean
	relocate: Relocate | undefined
	// Reads of the source itself still running, and whether it is closed once they end (it was retired).
	reading: number
	closing: boolean
	close: (() => void) | undefined
	// A save made a new file from this one (it may be gone: a drive without versioning deletes it).
	superseded: boolean
}

const gates = new WeakMap<ByteSource, SourceGate>()

// A deck's save that landed and waits for its commit (until the commit or COMMIT_WAIT_MS): a turn starts after it. A
// command run between an upload's answer and its commit would read the old package, whose reads wait for the commit
// and then find the parts it rewrote gone (refused stale); after the commit it reads the file the save made.
const landings = new WeakMap<Deck, Promise<void>>()

function staleError(): PresentationError {
	return new PresentationError("stale", "the deck was rebased onto its saved file")
}

export function rebasableSource(source: RemoteByteSource): RemoteByteSource {
	const gate: SourceGate = {
		held: undefined,
		release: undefined,
		retired: false,
		relocate: undefined,
		reading: 0,
		closing: false,
		close: source.close === undefined ? undefined : () => source.close?.(),
		superseded: false
	}
	// A read of the source itself: a retired source is closed once the last one ends.
	const own = async <T>(read: () => Promise<T>): Promise<T> => {
		gate.reading++

		try {
			return await read()
		} catch (error) {
			// A read of a file a save superseded (deleted by now): the deck's state moved on, typed for the caller.
			if (gate.superseded && !(error instanceof PresentationError)) throw staleError()

			throw error
		} finally {
			gate.reading--
			closeIfIdle(gate)
		}
	}
	// The source to read [offset, offset + length) from once any hold ended.
	const target = async (offset: number, length: number): Promise<{ readonly source: ByteSource; readonly offset: number }> => {
		while (gate.held !== undefined) await gate.held

		if (!gate.retired) return { source, offset }

		const moved = gate.relocate?.(offset, length)

		if (moved === undefined) throw staleError()

		return moved
	}
	const read: ByteSource["read"] = async (offset, length) => {
		const at = await target(offset, length)

		return at.source === source ? own(() => source.read(offset, length)) : at.source.read(at.offset, length)
	}
	const wrapped: RemoteByteSource = { size: source.size, read }
	const checked = source.readChecked

	if (checked !== undefined) {
		wrapped.readChecked = async (offset, length, crc) => {
			const at = await target(offset, length)

			if (at.source === source) return own(() => checked.call(source, offset, length, crc))

			const moved = at.source.readChecked

			if (moved !== undefined) return moved.call(at.source, at.offset, length, crc)

			// The saved file held in memory: nothing between here and its bytes to check.
			const bytes = await at.source.read(at.offset, length)

			return { bytes, crc: crc32(bytes, crc) }
		}
	}

	const begin = source.beginCopies

	if (begin !== undefined) wrapped.beginCopies = () => begin.call(source)

	const media = source.readMedia

	if (media !== undefined) {
		wrapped.readMedia = async (offset, length) => {
			const at = await target(offset, length)

			if (at.source === source) return own(() => media.call(source, offset, length))

			const moved = (at.source as RemoteByteSource).readMedia

			return moved === undefined ? at.source.read(at.offset, length) : moved.call(at.source, at.offset, length)
		}
	}

	gates.set(wrapped, gate)

	return wrapped
}

function closeIfIdle(gate: SourceGate): void {
	if (!gate.closing || gate.reading > 0) return

	gate.closing = false
	gate.close?.()
	gate.close = undefined
}

// A retired source is read no more: its host lets go of it (a range port's serving side) once reads in flight end.
function closeRetired(source: ByteSource): void {
	const gate = gates.get(source)

	if (gate === undefined) return

	gate.closing = true
	closeIfIdle(gate)
}

function holdReads(source: ByteSource): () => void {
	const gate = gates.get(source)

	if (gate === undefined || gate.held !== undefined) return () => undefined

	const held = Promise.withResolvers<undefined>()

	gate.superseded = true

	const release = (): void => {
		// Once: a later hold of the same source is that save's own.
		if (gate.held !== held.promise) return

		gate.held = undefined
		gate.release = undefined
		held.resolve(undefined)
	}

	gate.held = held.promise
	gate.release = release

	return release
}

function retire(source: ByteSource, relocate?: Relocate): void {
	const gate = gates.get(source)

	if (gate === undefined) return

	gate.retired = true
	gate.relocate = relocate
	gate.release?.()
}

// Each copied entry's raw bytes (local header to the end of its data) as one span in the old file and the saved one:
// the writer copied them verbatim, so a read inside one span reads the same bytes at the new offset. A span ends where
// the next entry (or the central directory) begins in either file, which in the written file is exactly its length.
function relocation(from: ZipArchive, to: ZipArchive, target: ByteSource, written: ReadonlySet<string>): Relocate {
	const bounds = (archive: ZipArchive): Map<string, { readonly start: number; readonly end: number }> => {
		const sorted = [...archive.entries].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset)
		const out = new Map<string, { readonly start: number; readonly end: number }>()

		sorted.forEach((entry, k) => {
			out.set(entry.name, { start: entry.localHeaderOffset, end: sorted[k + 1]?.localHeaderOffset ?? archive.dataEnd })
		})

		return out
	}
	const before = bounds(from)
	const after = bounds(to)
	const spans: { readonly start: number; readonly end: number; readonly moved: number }[] = []

	for (const [name, old] of before) {
		const now = after.get(name)

		if (now === undefined || written.has(name)) continue

		spans.push({ start: old.start, end: old.start + Math.min(old.end - old.start, now.end - now.start), moved: now.start })
	}

	spans.sort((a, b) => a.start - b.start)

	return (offset, length) => {
		let low = 0
		let high = spans.length - 1

		while (low <= high) {
			const middle = (low + high) >>> 1
			const span = spans[middle]

			if (span === undefined) break

			if (offset < span.start) high = middle - 1
			else if (offset >= span.end) low = middle + 1
			else return offset + length <= span.end ? { source: target, offset: span.moved + offset - span.start } : undefined
		}

		return undefined
	}
}

// A deck's sealing as its protection stood in a save's turn: the save seals with it whatever the password does after,
// and ends it when the save ends (a password changed meanwhile lets go of its key only then).
export interface HeldSeal {
	seal(zip: Uint8Array, slicing: Slicing): Promise<Uint8Array>
	end(): void
}

// Holds the sealing of an encrypted deck's save as its password stands now.
export type SealPackage = (deck: Deck) => HeldSeal

// A format's save: the splice writer, what it reads the session's package as (pptx: the archive and package plus the
// deck's part map; odp: the reader's parts), and the sealing of encrypted packages.
export interface DeckSaver<S = PptxSource> {
	readonly writer: {
		snapshot(input: {
			readonly deck: Deck
			readonly source: S
			readonly changes: DeckChanges
			readonly revision: number
			readonly prune?: readonly string[]
			readonly keep?: readonly string[]
			// The entries this session's saves wrote (prune.ts): an ODP save judges the source's apart from them.
			readonly own?: readonly string[]
		}): Promise<PptxSnapshot | Refused>
		write: SpliceWriter["write"]
	}
	// The writer's proofs of a snapshot alone (before anything is written), where it has them: the whole gate (before a
	// prune), and what every save checks; each against the damage the source file had when the session opened it.
	readonly proof?: {
		readonly gate: (snapshot: PptxSnapshot, baseline: ReadonlySet<string>) => Promise<Refused | undefined>
		readonly every: (snapshot: PptxSnapshot, baseline: ReadonlySet<string>) => Promise<Refused | undefined>
		readonly baseline: (source: S) => Promise<ReadonlySet<string>>
	}
	readonly source?: (session: EngineSession) => S
	readonly seal?: SealPackage
	// Whether `seal` also wraps this deck's plain package (a flat XML document): its zip is then written in memory and
	// what goes out is the seal's.
	readonly wraps?: (deck: Deck) => boolean
}

// The session's base source moved to the saved file: re-open the package over it and rebind the model's refs.
export type DeckRebaser = (session: EngineSession, source: ByteSource, saved: SavedPackage) => Promise<OpenedPackage>

export interface SaveDependencies {
	readonly savers: { readonly pptx?: DeckSaver; readonly ppt?: DeckSaver; readonly odp?: DeckSaver<OdpSaveSource> }
	readonly rebasers: { readonly [F in Format]?: DeckRebaser }
	// Packages up to this size are written in memory (default IN_MEMORY_LIMIT).
	readonly inMemoryLimit?: number
	// How long a save waits for the page to commit the written save before it (default COMMIT_WAIT_MS).
	readonly commitWaitMs?: number
}

// What a written save leaves for the rebase.
export interface SavedPackage {
	readonly revision: number
	readonly point: { readonly revision: number }
	// The saved zip (the decrypted one of an encrypted deck) in the pieces it was written in, kept when it was written
	// in memory.
	readonly zip: readonly Uint8Array[] | undefined
	readonly size: number
	// Entry names the writer wrote anew (replaced or added): the rest are byte copies.
	readonly written: ReadonlySet<string>
	readonly report: WriteZipReport
	// The inserted media and images it wrote, which become their parts when it commits.
	readonly inserted?: InsertedWrites | undefined
	// The entries it added that are the session's own (prune.ts), and those it left out.
	readonly authored?: readonly string[]
	readonly pruned?: readonly string[]
	// The password change it wrote (passwordChanges).
	readonly reseal?: number
	// What its snapshot saw of the deck.
	readonly seen?: DeckSnapshot
}

interface PendingSave {
	readonly saved: SavedPackage
	// Ends the hold on the old source's reads.
	readonly release: () => void
	// Ends the save's turn (savesOf.cycle): the next save may run.
	readonly settle: () => void
}

// A package written in memory whose upload did not make the file: a retry at the same revision sends it again instead
// of reading every copy from the source once more. Dropped by any other save, a commit and the session's close.
interface RetainedSave {
	readonly revision: number
	readonly package: OpenedPackage
	readonly zip: readonly Uint8Array[]
	// What goes out: the zip, or for an encrypted deck the sealed file.
	readonly upload: readonly Uint8Array[]
	readonly written: ReadonlySet<string>
	readonly report: WriteZipReport
	readonly inserted: InsertedWrites | undefined
	readonly authored?: readonly string[]
	readonly pruned?: readonly string[]
	readonly reseal?: number
	readonly seen?: DeckSnapshot
	// The deck's protection it was sealed (or left plain) for (protections).
	readonly protection: number | undefined
}

interface SessionSaves {
	// A save is between its snapshot and its upload's answer.
	running: boolean
	pending: PendingSave | undefined
	retained: RetainedSave | undefined
	// The last save the page started, until it ends: answered without a file, or written and committed (or not
	// committed within COMMIT_WAIT_MS of its upload's answer). A save started meanwhile waits for it.
	cycle: Promise<void> | undefined
	// The revision of the last save the session committed itself, the page's commit not having come in time.
	committedLate: number | undefined
}

// How long a save waits, after the save before it was uploaded, for the page to commit that one (it always does at
// once; a page that does not, keeps the next save waiting no longer than this).
export const COMMIT_WAIT_MS = 10_000

const sessions = new WeakMap<EngineSession, SessionSaves>()

function savesOf(session: EngineSession): SessionSaves {
	let saves = sessions.get(session)

	if (saves === undefined) {
		saves = { running: false, pending: undefined, retained: undefined, cycle: undefined, committedLate: undefined }
		sessions.set(session, saves)
		session.onClose(() => {
			saves?.pending?.release()
			saves?.pending?.settle()

			if (saves !== undefined) saves.retained = undefined

			sessions.delete(session)
		})
	}

	return saves
}

function isRefused(value: object): value is Refused {
	return (value as { kind?: unknown }).kind === "refused"
}

function refusedResult(reason: PresentationRefusal): SaveResult {
	return { kind: "refused", reason }
}

// A ByteSink that counts and reports progress over the port writer.
function progressOf(session: EngineSession, writer: SavePortWriter, total: number | undefined): void {
	let reported = 0

	writer.onSent = sent => {
		if (sent - reported < PROGRESS_STEP) return

		reported = sent
		session.emit({ type: "saveProgress", sent, ...(total === undefined ? {} : { total }) })
	}
}

// A sink keeping everything written (the writer never touches a chunk again once written), and passing it on to
// `sink` when given: the saved zip of a package small enough to rebase from memory, or the zip an encrypted deck seals.
// Kept as the pieces written (one copy of the package); consecutive views of one buffer come back as one view.
function keepingSink(sink: ByteSink | undefined): ByteSink & { chunks(): readonly Uint8Array[] } {
	const kept: Uint8Array[] = []

	return {
		async write(chunk) {
			const last = kept.at(-1)

			if (last !== undefined && chunk.buffer === last.buffer && chunk.byteOffset === last.byteOffset + last.length) {
				kept[kept.length - 1] = new Uint8Array(last.buffer, last.byteOffset, last.length + chunk.length)
			} else {
				kept.push(chunk)
			}

			await sink?.write(chunk)
		},
		close: () => sink?.close() ?? Promise.resolve(),
		chunks: () => kept
	}
}

// The kept zip as the session's source once it is rebased onto it. A stored part of the writer's batch size or more is
// a kept chunk of its own, so a read of that part whole is a view covering a kept chunk's whole buffer, which an answer
// would transfer (its view owns its buffer) and so detach under the session: such a read is copied. Any other read is
// handed on as it is (one within a chunk shares a larger buffer, one across chunks is already an array of its own).
function keptSource(chunks: readonly Uint8Array[]): ByteSource {
	const source = chunksSource(chunks)
	const buffers = new Set<ArrayBufferLike>(chunks.map(chunk => chunk.buffer))

	return {
		size: source.size,
		async read(offset, length) {
			const bytes = await source.read(offset, length)

			return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && buffers.has(bytes.buffer)
				? bytes.slice()
				: bytes
		}
	}
}

// The pieces as one array: only for a consumer that needs one (sealing).
function joined(chunks: readonly Uint8Array[]): Uint8Array {
	if (chunks.length === 1 && chunks[0] !== undefined) return chunks[0]

	const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
	let at = 0

	for (const chunk of chunks) {
		out.set(chunk, at)
		at += chunk.length
	}

	return out
}

function lengthOf(chunks: readonly Uint8Array[]): number {
	return chunks.reduce((sum, chunk) => sum + chunk.length, 0)
}

// The parts a snapshot replaces, adds or removes whose bytes are not the source's (an entry it adds or removes always
// is). Read only for a writer that answered "unchanged", so at most the few parts it was asked about.
async function partsDiffering(snapshot: PptxSnapshot, archive: ZipArchive | undefined): Promise<string[]> {
	const changes = snapshot.changes
	const out = [...(changes.add ?? []).map(part => part.name), ...(changes.remove ?? [])]

	for (const part of changes.replace ?? []) {
		const entry = archive?.entries.find(candidate => partKey(candidate.name) === partKey(part.name))
		if (entry === undefined || entry.uncompressedSize !== part.bytes.length) {
			out.push(part.name)

			continue
		}

		const [source, bytes] = await Promise.all([archive!.read(entry), joinBytes(part.bytes)])

		if (source.length !== bytes.length || source.some((byte, k) => byte !== bytes[k])) out.push(part.name)
	}

	return out
}

// Bytes this save read from the base source when the source cannot tell (no copy pass): the copies.
function downloadedBytes(pkg: OpenedPackage, report: WriteZipReport, written: ReadonlySet<string>): number {
	if (pkg.sourceKind !== "range") return 0

	let sum = 0

	if (report.copies.size > 0) {
		for (const copy of report.copies.values()) sum += copy.length

		return sum
	}

	for (const entry of pkg.archive?.entries ?? []) {
		if (!written.has(entry.name)) sum += 30 + entry.nameBytes.length + entry.extra.length + entry.compressedSize
	}

	return sum
}

function writtenNames(snapshot: PptxSnapshot): Set<string> {
	return new Set([...(snapshot.changes.replace ?? []), ...(snapshot.changes.add ?? [])].map(change => change.name))
}

export function packageSource(session: EngineSession): PptxSource {
	const pkg = session.package

	if (pkg.archive === undefined || pkg.opc === undefined) {
		throw new PresentationError("notImplemented", "a deck without its package archive cannot be saved in place")
	}

	return { archive: pkg.archive, package: pkg.opc }
}

// The save method: writes the session's changes to `port` (the SDK worker's upload reads it). The upload ends with a
// file only when every check passed; then the old source's reads are held until commitSaved rebases the session.
export async function saveSession(
	context: CallContext,
	options: { readonly reason: "user" | "auto"; readonly port: PortLike },
	dependencies: SaveDependencies
): Promise<SaveResult> {
	const { session } = context
	const deck = session.deck
	const writer = savePortWriter(options.port as SavePortEnd)
	const end = (reason: SavePortAbortReason, result: SaveResult): SaveResult => {
		writer.abort(reason)

		return result
	}

	if (deck.gate.length > 0) return end("refused", refusedResult("viewOnly"))

	const history = histories.get(deck)

	// Clean with no save or command ahead of it and no password change: nothing to write. Otherwise whether it is
	// dirty is asked in its turn, after the commands queued before it.
	if (history === undefined || (!history.dirty && !passwordChanges.has(deck) && turnsIdle(session, deck)))
		return end("unchanged", { kind: "unchanged" })

	const saver = dependencies.savers[deck.format]

	if (saver === undefined) return end("refused", refusedResult("notImplemented"))
	// The format's saver over its own source type (a saver without `source` reads the pptx package).
	const active = saver as DeckSaver<unknown>
	const sealing = (): boolean => deck.protection.encrypted !== undefined || active.wraps?.(deck) === true

	if (sealing() && saver.seal === undefined) return end("refused", refusedResult("notImplemented"))

	const saves = savesOf(session)
	// Saves the page starts back to back (a double Mod+S, an autosave meeting one) run one after another: each waits
	// for the one before to end and, written, to be committed, so it saves against the file that one made (its old file
	// may be gone) and never overlaps its rebase.
	const before = saves.cycle
	const cycle = Promise.withResolvers<void>()
	let landed = false

	saves.cycle = cycle.promise

	const ended = (): void => {
		cycle.resolve()

		if (saves.cycle === cycle.promise) saves.cycle = undefined
		if (landings.get(deck) === cycle.promise) landings.delete(deck)
	}

	if (before !== undefined) await before

	if (saves.running) {
		ended()

		return end("refused", refusedResult("locked"))
	}

	// A written save the page did not commit in time: kept in memory, the session moves onto the file it made (the old
	// one may be gone) and the late commit finds it done; otherwise its hold on the old file's reads ends and this save
	// reads that file as the session still does (one refusal where it is gone), the save staying for its late commit
	// until this one lands.
	const late = saves.pending

	if (late !== undefined && late.saved.zip !== undefined) {
		try {
			await commitLate(context, late, dependencies)
		} catch {
			ended()

			return end("refused", refusedResult("stale"))
		}
	} else late?.release()

	saves.running = true
	context.signal.onAbort(() => {
		writer.abort("cancelled")
	})

	let point: { readonly revision: number } | undefined
	// The parts the snapshot was taken for: a writer that then finds nothing to write in them is wrong, never "saved".
	let changedParts = 0

	// The changed slides as the snapshot saw them: what a refusal of the writer's check names is resolved on it.
	let outline: DeckOutline | undefined
	// The sealing taken in the turn with the password change the save writes (reseal), or none for a plain deck.
	let held: HeldSeal | undefined
	// The shapes and frames as the package holds them.
	let seen: DeckSnapshot | undefined
	// The protection the package is sealed (or left plain) for, read in the same turn as the sealing.
	let protection: number | undefined

	try {
		const taken = await deckTurn(deck, async () => {
			protection = protections.get(deck)

			if (sealing()) {
				if (active.seal === undefined) throw new PresentationError("notImplemented", "seal an encrypted deck")

				held = active.seal(deck)
			}

			history.settle?.()

			const reseal = passwordChanges.get(deck)
			// No edit to write, the password changed: the package as it is, copied whole.
			const whole = (): { readonly revision: number; readonly whole: true; readonly reseal: number } | undefined => {
				if (reseal === undefined) return undefined

				point = history.savePoint()

				return { revision: point.revision, whole: true, reseal }
			}

			if (!history.dirty) return whole()

			const changes = history.changes()

			changedParts = changes.parts.size + changes.presentation.size
			outline = deckOutline(deck, changes.parts.keys())

			// Dirty keys with nothing net to write (no part names them, an order no shape moved in): the file holds
			// this state, so it is the saved one from now and the page reads clean, not dirty with nothing to save.
			if (changes.empty) {
				history.commit(history.savePoint())

				return whole()
			}

			point = history.savePoint()

			// Edited diagrams laid out first: the writer saves the drawing the renderer draws.
			await layoutEditedDiagrams(session, changes, context.slicing)

			const retained = saves.retained

			saves.retained = undefined

			if (retained?.revision === point.revision && retained.package === session.package && retained.protection === protection) {
				return { revision: point.revision, retained }
			}

			const input = {
				deck,
				source: active.source === undefined ? packageSource(session) : active.source(session),
				changes,
				revision: point.revision
			}
			seen = noteSnapshotFrames(deck)

			const plan = await prunePlan(session, history.steps, mediaDropped(deck, changes))

			holdDeckParts(deck, plan.hold)

			const snapshot = await active.writer.snapshot({ ...input, prune: plan.prune, keep: plan.keep, own: plan.own ?? [] })
			const proof = active.proof

			if (proof === undefined || isRefused(snapshot)) return { revision: point.revision, snapshot, reseal }

			// The damage the source file had at open, read once: a save of this session is never let off for its own.
			let baseline = sourceDamage.get(deck)

			if (baseline === undefined) {
				const reading = proof.baseline(input.source)

				baseline = reading
				sourceDamage.set(deck, reading)
				reading.catch(() => {
					if (sourceDamage.get(deck) === reading) sourceDamage.delete(deck)
				})
			}

			const known = await baseline
			// The proof is the judge of what the prune would leave out: a part the package written still needs stays (the
			// save keeps it rather than refuse); damage the save would write refuses it.
			const failed = plan.prune.length > 0 ? await proof.gate(snapshot, known) : await proof.every(snapshot, known)

			if (failed?.reason !== "proofFailed") return { revision: point.revision, snapshot: failed ?? snapshot, reseal }
			if (plan.prune.length === 0) return { revision: point.revision, snapshot: failed, reseal }

			const kept = await active.writer.snapshot({ ...input, keep: plan.keep, own: plan.own ?? [] })
			const still = isRefused(kept) ? undefined : await proof.every(kept, known)

			return { revision: point.revision, snapshot: still ?? kept, reseal }
		})

		if (taken === undefined) return unchanged()

		// From here the save writes: the page opens the upload now (savePortAnnounced).
		if ("retained" in taken) {
			writer.announce()

			return await resend(taken.retained)
		}

		if ("whole" in taken) {
			writer.announce()

			return await copyWhole(taken.revision, taken.reseal)
		}

		// A writer's stale (a part the session held is gone) is this session's fault, not a change of the file: stale
		// answers only a save the file's rebase overtook.
		if (isRefused(taken.snapshot))
			return await refuse(taken.snapshot.reason === "stale" ? "failed" : taken.snapshot.reason, taken.snapshot.detail)

		writer.announce()

		return await write(taken.snapshot, taken.revision, taken.reseal)
	} catch (error) {
		if (point !== undefined) history.abandon(point)

		const reason =
			error instanceof SavePortAbortedError
				? "aborted"
				: error instanceof PresentationError
					? error.reason
					: context.signal.aborted
						? "aborted"
						: "failed"

		return end(reason === "aborted" ? "cancelled" : "failed", refusedResult(reason))
	} finally {
		held?.end()
		saves.running = false

		if (!landed) ended()
	}

	// Nothing written while the deck read dirty: the saved state moved, so the page's indicator follows.
	function unchanged(): SaveResult {
		if (history !== undefined) emitSavedState(session, history)

		return end("unchanged", { kind: "unchanged" })
	}

	// The writer's check refused the changes of some parts: their ops are reverted (when the history can) and the
	// user is told how many.
	async function refuse(reason: PresentationRefusal, detail: string | undefined): Promise<SaveResult> {
		if (point !== undefined) history?.abandon(point)

		const parts = detail === undefined ? undefined : partsNamed(detail)
		const edits = detail === undefined || outline === undefined ? undefined : refusedEdits(outline, detail)
		const revert = history?.revert
		// In the deck's turn, as any change of the model.
		const reverted =
			reason === "proofFailed" && parts !== undefined && revert !== undefined
				? await deckTurn(deck, () => revert.call(history, parts, edits))
				: undefined

		if (reverted !== undefined && reverted > 0) session.emit({ type: "notice", notice: { kind: "saveReverted", ops: reverted } })

		return end("refused", refusedResult(reason))
	}

	// The kept zip sealed for an encrypted deck and sent: what goes out.
	async function sealed(zip: readonly Uint8Array[] | undefined, seal: HeldSeal | undefined): Promise<readonly Uint8Array[] | undefined> {
		if (seal === undefined || zip === undefined) return zip

		return [
			await sealInto(
				() => joined(zip),
				bytes => seal.seal(bytes, context.slicing),
				writer,
				file => progressOf(session, writer, file.length)
			)
		]
	}

	// The session's package copied whole (a password change with no edit), sealed as the deck was protected in the turn.
	async function copyWhole(revision: number, reseal: number): Promise<SaveResult> {
		const pkg = session.package
		const archive = pkg.archive

		if (archive === undefined) {
			if (point !== undefined) history?.abandon(point)

			return end("refused", refusedResult("notImplemented"))
		}

		const seal = held
		const limit = dependencies.inMemoryLimit ?? IN_MEMORY_LIMIT
		const kept = seal !== undefined ? keepingSink(undefined) : pkg.bytes <= limit ? keepingSink(writer) : undefined

		if (seal === undefined) progressOf(session, writer, undefined)

		const pass = (pkg.source as RemoteByteSource).beginCopies?.()
		let downloaded: number | undefined
		let report: WriteZipReport

		try {
			report = await writeZip({ items: archive.entries.map(entry => ({ kind: "copy", entry })) }, archive, kept ?? writer)
		} finally {
			downloaded = pass?.end()
		}

		const zip = kept?.chunks()
		const written = new Set<string>()

		return land(
			{ revision, zip, upload: await sealed(zip, seal), written, report, package: pkg, inserted: undefined, reseal, protection },
			downloaded ?? downloadedBytes(pkg, report, written)
		)
	}

	async function write(snapshot: PptxSnapshot, revision: number, reseal: number | undefined): Promise<SaveResult> {
		const pkg = session.package
		const limit = dependencies.inMemoryLimit ?? IN_MEMORY_LIMIT
		const seal = held
		// Sealed: the whole zip in memory first, whatever its size (the deck itself is held decrypted in memory).
		const writeOptions: PptxSaveOptions = {
			slicing: context.slicing,
			inMemoryLimit: seal === undefined ? limit : Number.POSITIVE_INFINITY
		}
		const small = pkg.bytes + addedBytes(snapshot.changes) <= limit
		const kept = seal !== undefined ? keepingSink(undefined) : small ? keepingSink(writer) : undefined
		const sink: ByteSink = kept ?? writer

		if (seal === undefined) progressOf(session, writer, undefined)

		// The copies read in one pass over the source, which a remote one serves from blocks fetched once each.
		const pass = (pkg.source as RemoteByteSource).beginCopies?.()
		let downloaded: number | undefined
		let outcome: Awaited<ReturnType<SpliceWriter["write"]>>

		try {
			outcome = await active.writer.write(snapshot, sink, writeOptions)
		} finally {
			downloaded = pass?.end()
		}

		if (outcome.kind === "unchanged") {
			// The snapshot was taken because parts changed: "nothing to write" marks them saved only when what the
			// snapshot holds for them is the source's own bytes. A part that differs refuses the save (the deck stays
			// dirty) rather than be dropped as saved.
			const differing = changedParts > 0 ? await partsDiffering(snapshot, pkg.archive) : []

			if (differing.length > 0) {
				return refuse("failed", `unwritten parts differ from the source: ${differing.join(", ")}`)
			}

			if (point !== undefined) history?.commit(point)

			return unchanged()
		}

		if (outcome.kind === "refused") return refuse(outcome.reason, outcome.detail)

		const zip = kept?.chunks()
		const upload = await sealed(zip, seal)
		const written = writtenNames(snapshot)
		const transfer = { downloaded: downloaded ?? downloadedBytes(pkg, outcome.report, written) }
		const inserted = insertedWrites(deck, snapshot.changes.add, snapshot.changes.replace)
		const authored = authoredEntries(deck, snapshot.changes.add)
		const pruned = snapshot.changes.remove ?? []

		return land(
			{
				revision,
				zip,
				upload,
				written,
				report: outcome.report,
				package: pkg,
				inserted,
				authored,
				pruned,
				...(reseal === undefined ? {} : { reseal }),
				...(seen === undefined ? {} : { seen }),
				protection
			},
			transfer.downloaded
		)
	}

	// A retained package sent again: nothing is read from the source.
	async function resend(retained: RetainedSave): Promise<SaveResult> {
		progressOf(session, writer, lengthOf(retained.upload))

		for (const chunk of retained.upload) await writer.write(chunk)

		await writer.close()

		return land({ ...retained }, 0)
	}

	// The written package's upload ends; the file it made is pending for commitSaved.
	async function land(
		saved: Omit<RetainedSave, "zip" | "upload"> & {
			readonly zip: readonly Uint8Array[] | undefined
			readonly upload: readonly Uint8Array[] | undefined
		},
		downloaded: number
	): Promise<SaveResult> {
		const { revision, zip, upload, written, report, inserted, authored, pruned, reseal, protection: sealedFor } = saved
		const release = holdReads(saved.package.source)

		writer.commit()

		// The page giving up on the save (its call aborted) counts as no file.
		const uploaded = await Promise.race([
			writer.uploaded,
			new Promise<boolean>(resolve => {
				context.signal.onAbort(() => {
					resolve(false)
				})
			})
		])

		if (!uploaded) {
			release()

			// Kept for a retry at this revision (an autosave after a failed upload sends it again, downloading nothing),
			// unless the password changed while it was out.
			if (zip !== undefined && upload !== undefined && sealedFor === protections.get(deck)) {
				savesOf(session).retained = {
					revision,
					package: saved.package,
					zip,
					upload,
					written,
					report,
					inserted,
					...(authored === undefined ? {} : { authored }),
					...(pruned === undefined ? {} : { pruned }),
					...(reseal === undefined ? {} : { reseal }),
					...(saved.seen === undefined ? {} : { seen: saved.seen }),
					protection: sealedFor
				}
			}

			throw new PresentationError("failed", "the upload did not make the file")
		}

		const saves = savesOf(session)

		// This save's file supersedes one the page never committed.
		saves.pending?.release()
		saves.pending?.settle()

		// Not committed in time: the reads held for the commit go on against the old file (a typed stale where it is
		// gone), and the next save may run.
		const wait = setTimer(() => {
			release()
			ended()
		}, dependencies.commitWaitMs ?? COMMIT_WAIT_MS)

		;(wait as { unref?: () => void } | undefined)?.unref?.()
		landed = true
		landings.set(deck, cycle.promise)
		saves.pending = {
			settle: () => {
				clearTimer(wait)
				ended()
			},
			saved: {
				revision,
				point: point ?? { revision },
				zip,
				size: report.size,
				written,
				report,
				inserted,
				...(authored === undefined ? {} : { authored }),
				...(pruned === undefined ? {} : { pruned }),
				...(reseal === undefined ? {} : { reseal }),
				...(saved.seen === undefined ? {} : { seen: saved.seen })
			},
			release
		}

		session.emit({ type: "saveProgress", sent: writer.sent, total: writer.sent })

		const notices: PresentationNotice[] = []
		const result = {
			kind: "written" as const,
			bytes: writer.sent,
			revision,
			notices,
			// Network bytes of this save: the package uploaded, and what a range-backed deck downloaded for its copies.
			transfer: { uploaded: writer.sent, downloaded }
		}

		return result
	}
}

// The commitSaved method: the saved file is the session's base from now on. The source is the written zip when it
// was kept in memory, otherwise the new file's range port; the package is re-opened over it and the model's refs
// rebound, then the history's saved state is the save's.
export async function commitSavedSession(
	context: CallContext,
	options: { readonly file: DriveFileRef; readonly port: PortLike; readonly size: number; readonly revision: number },
	dependencies: SaveDependencies
): Promise<{ readonly dirty: boolean }> {
	const pending = savesOf(context.session).pending
	const own = pending?.saved.revision === options.revision ? pending : undefined

	try {
		return await commitPending(context, options, dependencies)
	} finally {
		// Rebased (or not), the save's turn ends: a save waiting behind it runs against the session as it is now.
		own?.settle()
	}
}

async function commitPending(
	context: CallContext,
	options: { readonly file: DriveFileRef; readonly port: PortLike; readonly size: number; readonly revision: number },
	dependencies: SaveDependencies
): Promise<{ readonly dirty: boolean }> {
	const { session } = context
	const saves = savesOf(session)
	const pending = saves.pending
	const history = histories.get(session.deck)

	if (pending?.saved.revision !== options.revision) {
		closeUnused(session, options)

		// The page's commit of a save the session moved onto itself (commitLate): nothing left to do.
		if (saves.committedLate === options.revision) return { dirty: (history?.dirty ?? false) || passwordChanges.has(session.deck) }

		throw new PresentationError("stale", `no written save at revision ${String(options.revision)}`)
	}

	let raw: ByteSource

	if (pending.saved.zip !== undefined) {
		closeUnused(session, options)
		raw = keptSource(pending.saved.zip)
	} else {
		if (session.rangeSource === undefined) {
			options.port.close()

			throw new PresentationError("notImplemented", "range sources")
		}

		raw = session.rangeSource({ kind: "range", port: options.port, size: options.size, checked: true })
	}

	return await rebaseOnto(context, pending, raw, dependencies)
}

// A written save the page did not commit within the wait, rebased from the zip it kept: as its commit would.
async function commitLate(context: CallContext, pending: PendingSave, dependencies: SaveDependencies): Promise<void> {
	const zip = pending.saved.zip

	if (zip === undefined) return

	savesOf(context.session).committedLate = pending.saved.revision
	await rebaseOnto(context, pending, keptSource(zip), dependencies)
	pending.settle()
}

// The saved file is the session's base from now on (commitSavedSession's work once its source is chosen).
async function rebaseOnto(
	context: CallContext,
	pending: PendingSave,
	raw: ByteSource,
	dependencies: SaveDependencies
): Promise<{ readonly dirty: boolean }> {
	const { session } = context
	const saves = savesOf(session)
	const history = histories.get(session.deck)
	const rebaser = dependencies.rebasers[session.deck.format]
	const old = session.package

	saves.pending = undefined
	saves.retained = undefined

	// The save landed whatever the rebase does next, the password it wrote with it (unless changed since).
	history?.commit(pending.saved.point)

	if (pending.saved.reseal !== undefined && passwordChanges.get(session.deck) === pending.saved.reseal)
		passwordChanges.delete(session.deck)

	try {
		if (rebaser === undefined) throw new PresentationError("notImplemented", `rebase ${session.deck.format}`)

		session.package = await rebaser(session, rebasableSource(raw), pending.saved)
	} catch (error) {
		// The new file's source is not the session's: its host lets go of it.
		;(raw as RemoteByteSource).close?.()
		// The old file may be gone: the session cannot read on safely.
		retire(old.source)
		closeRetired(old.source)
		session.emit({ type: "error", reason: "stale", message: error instanceof Error ? error.message : String(error) })

		throw error
	}

	// Reads of the old file still to come (held until now, or from handles parsed before the rebase) read the saved
	// file where it holds the same bytes.
	const archive = session.package.archive

	retire(
		old.source,
		old.archive === undefined || archive === undefined
			? undefined
			: relocation(old.archive, archive, session.package.source, pending.saved.written)
	)
	closeRetired(old.source)
	// Inserted media and images are the parts the save wrote from now on (their device files, drive ports and bytes let go).
	commitInsertedWrites(session, pending.saved.inserted)
	// The entries the save added are the session's own from now on; those it left out are gone.
	// The parts the save's emits let go of are the session's to leave out from now on (once nothing names them).
	commitAuthoredEntries(
		session,
		[
			...(pending.saved.authored ?? []),
			...releasedDeckParts(session.deck).filter(name => !(pending.saved.pruned ?? []).includes(name))
		],
		pending.saved.pruned
	)

	history?.landed?.()

	const dirty = (history?.dirty ?? false) || passwordChanges.has(session.deck)

	// The saved state moved: the page's dirty indicator and unsaved guard follow (no slide changed).
	if (history === undefined) session.emit({ type: "changed", revision: 0, dirty, slides: [] })
	else emitSavedState(session, history)

	return { dirty }
}

// No turn of the deck is queued or running and no save is in its turn: a clean history is clean for a save now.
function turnsIdle(session: EngineSession, deck: Deck): boolean {
	return (queued.get(deck) ?? 0) === 0 && sessions.get(session)?.cycle === undefined
}

// The session's deck has no turn queued or running and no save in its cycle (parsed slides may be let go of).
export function deckTurnsIdle(session: EngineSession): boolean {
	return turnsIdle(session, session.deck)
}

function emitSavedState(session: EngineSession, history: SaveHistory): void {
	session.emit({
		type: "changed",
		revision: history.revision,
		dirty: history.dirty,
		...(history.dirtyBytes === undefined ? {} : { dirtyBytes: history.dirtyBytes }),
		slides: []
	})
}

// The saved file's port when the session does not read through it: closed through the host, which shuts its serving
// side down at once (a port merely closed here would keep that side waiting for its idle timeout).
function closeUnused(session: EngineSession, options: { readonly port: PortLike; readonly size: number }): void {
	if (session.rangeSource === undefined) {
		options.port.close()

		return
	}

	const source: RemoteByteSource = session.rangeSource({ kind: "range", port: options.port, size: options.size, checked: true })

	if (source.close === undefined) options.port.close()
	else source.close()
}

// The element of the document written each element of the one it was written from is (sourcePath.ts), as they are asked
// for: by the document written, by the element's number.
export type MovedNodes = Map<XmlDocument, Map<number, number | undefined>>

export function movedNode(
	resolved: MovedNodes,
	{ from, to }: { readonly from: XmlDocument; readonly to: XmlDocument },
	node: number
): number | undefined {
	let nodes = resolved.get(to)

	if (nodes === undefined) {
		nodes = new Map()
		resolved.set(to, nodes)
	}

	if (!nodes.has(node)) nodes.set(node, resolvePath(to, structuralPath(from, node)))

	return nodes.get(node)
}

// Every pptx SourceRef of the model moves to `epoch`; refs into a part the save rewrote are rebound into its new
// document by structure (a shape by its cNvPr id, every other element by its name and position among same-named
// siblings), and stay on their old epoch (refused as stale where read) when the new document has no such element. So
// do refs already stale: their node index is of an older document. Refs into markup the session holds ("raw:N") are
// not of any epoch and follow.
// `rewritten` is keyed by partKey. `resolved`: elements found already (movedNode), kept for the caller.
export function rebindSources(
	deck: Deck,
	epoch: number,
	rewritten: ReadonlyMap<string, { readonly from: XmlDocument; readonly to: XmlDocument }>,
	gone: ReadonlySet<string> = new Set(),
	resolved: MovedNodes = new Map()
): void {
	const remap = (src: SourceRef): SourceRef => {
		if (src.format !== "pptx" || (src.epoch !== epoch - 1 && !isRawPart(src.part))) return src

		const documents = rewritten.get(partKey(src.part))

		// A part the file written does not have: its sources stay stale (they name nothing of that file).
		if (documents === undefined) return gone.has(partKey(src.part)) ? src : { ...src, epoch }

		const node = movedNode(resolved, documents, src.node)

		return node === undefined ? src : { ...src, node, epoch }
	}

	visitSources(deck, remap)
}
