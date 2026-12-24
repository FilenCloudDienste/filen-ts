import { type } from "arktype"
import { isResumablePosition, MAX_RESUME_PCT, MIN_RESUME_DURATION_SEC } from "@filen/shared/videos"
import { kvGetJson, kvSetJson } from "@/lib/storage/adapter"
import { kvLoadOnce } from "@/lib/storage/kvBestEffort"
import { signOutWritesHeld } from "@/lib/signOutPending"
import { log } from "@/lib/log"

// Where a long video opened from Drive or Photos was left, kept on this device across sessions so the next open
// resumes there. The Videos tab keeps its own synced progress for library titles (videos/lib/watchState.ts); this is
// the same resume rule (isResumablePosition: five minutes or longer, between 5% and 90%) for any other video, kept
// local and capped. Keyed by the file's stable uuid, which survives a content edit, so an entry also carries the
// version's uuid and size: a replaced file of another size starts from the top. Read during boot (lib/sdk/boot.ts),
// so an open reads it synchronously.
//
// Tabs share the one row: a save applies only what this tab changed to the list as stored then, under a Web Lock, and
// the tab goes on with the result.

const KV_KEY = "media.videoResume.v1"
const LOCK = "filen-video-resume"

export const VIDEO_RESUME_CAP = 200

// [stableUuid, uuid, size, position (s), duration (s)], least recently used first.
const entrySchema = type(["string", "string", "number", "number", "number"])
const storeSchema = entrySchema.array()

type Entry = typeof entrySchema.infer

export interface ResumableFile {
	stableUuid: string
	uuid: string
	size: number
}

// An entry to store, or null to drop the key.
type Change = readonly [key: string, entry: Entry | null]

// Map insertion order is the LRU order: a write deletes and re-adds its key.
let entries = new Map<string, Entry>()
// Changes held in memory and not stored yet, oldest first.
const unsaved: Change[] = []
let saving = Promise.resolve()

function apply(target: Map<string, Entry>, changes: readonly Change[]): Map<string, Entry> {
	for (const [key, entry] of changes) {
		target.delete(key)

		if (entry !== null) {
			target.set(key, entry)
		}
	}

	for (const key of target.keys()) {
		if (target.size <= VIDEO_RESUME_CAP) {
			break
		}

		target.delete(key)
	}

	return target
}

function byKey(list: readonly Entry[]): Map<string, Entry> {
	return new Map(list.map(entry => [entry[0], entry]))
}

export const loadVideoResume = kvLoadOnce(
	KV_KEY,
	storeSchema,
	stored => {
		entries = apply(byKey(stored), unsaved)
	},
	"media",
	"video resume positions"
)

function change(key: string, entry: Entry | null): void {
	const next: Change = [key, entry]

	apply(entries, [next])

	if (!signOutWritesHeld()) {
		unsaved.push(next)
		saving = saving.then(() => save(next))
	}
}

// Stores the changes up to `last`, among them any an earlier save failed to. Never rejects, so the next save in the
// chain runs.
async function save(last: Change): Promise<void> {
	// The boot read must not land after this one and undo it.
	await loadVideoResume()

	try {
		// Absent outside secure contexts.
		await (typeof navigator.locks === "undefined" ? storeThrough(last) : navigator.locks.request(LOCK, () => storeThrough(last)))
	} catch (error) {
		log.warn("media", "failed to persist video resume positions", error)
	}
}

async function storeThrough(last: Change): Promise<void> {
	const list = byKey((await kvGetJson(KV_KEY, storeSchema)) ?? [])
	const changes = unsaved.slice(0, unsaved.indexOf(last) + 1)

	// A sign-out may have started during the read.
	if (signOutWritesHeld()) {
		return
	}

	const changed = changes.some(([key, entry]) => entry !== null || list.has(key))

	apply(list, changes)

	if (changed) {
		await kvSetJson(KV_KEY, [...list.values()])
	}

	unsaved.splice(0, changes.length)
	entries = apply(list, unsaved)
}

// The remembered position for `file`, in seconds, or undefined.
export function videoResumeAt(file: ResumableFile): number | undefined {
	const entry = entries.get(file.stableUuid)

	if (entry === undefined || (entry[1] !== file.uuid && entry[2] !== file.size)) {
		return undefined
	}

	return entry[3]
}

// Records where playback stands. A position worth resuming is kept (most recent last, the oldest past the cap
// dropped); anything else (the end reached, near it, or barely started) forgets the file. Only a real change writes.
export function recordVideoResume(file: ResumableFile, positionSec: number, durationSec: number, ended: boolean): void {
	const key = file.stableUuid
	const existing = entries.get(key)

	if (ended || !isResumablePosition({ pos: positionSec, dur: durationSec })) {
		// Unknown here, another tab may have stored it: finishing the video forgets that too, a glance at its start doesn't.
		const finished = durationSec >= MIN_RESUME_DURATION_SEC && (ended || (positionSec / durationSec) * 100 > MAX_RESUME_PCT)

		if (existing !== undefined || finished) {
			change(key, null)
		}

		return
	}

	const entry: Entry = [key, file.uuid, file.size, positionSec, durationSec]

	if (existing?.[1] !== file.uuid || Math.abs(existing[3] - positionSec) >= 1) {
		change(key, entry)
	} else {
		apply(entries, [[key, entry]])
	}
}
