import { type } from "arktype"
import { extensionStart } from "@filen/shared"
import {
	MEDIA_CODECS,
	PROBE_CONTAINERS,
	PROBE_INDEXES,
	VIDEO_CONTAINERS,
	type ProbeContainer,
	type ProbeTier,
	type VideoProbe
} from "@filen/shared/videos"

// The probe scheduler's rules and the persisted probe record. Plain and DOM-free.

// Where a probe request queues, lowest first: what the user acted on (play, a detail page), a card that
// stayed visible, a card near the viewport once scrolling stopped, then idle prefetch.
export const PROBE_RANK = {
	explicit: 0,
	visible: 1,
	nearViewport: 2,
	idle: 3
} as const

// How long a card stays visible before it asks for its probe.
export const CARD_PROBE_DWELL_MS = 400

export const PROBE_CONCURRENCY = 2

// A probe nobody wants any more keeps running this long, for a card scrolled straight back.
export const PROBE_DROP_GRACE_MS = 300

// An unwanted probe this many blocks from the end of its current read budget finishes (its record is
// persisted); any further from it, it is cancelled.
export const PROBE_FINISH_WITHIN_BLOCKS = 1

// The third failed download for a file ends its probing for the session, until the connection returns.
export const PROBE_FAILURE_LIMIT = 3

// Probes started per session before only explicit requests may start more.
export const PROBE_SESSION_SOFT_CAP = 200

export const PROBE_KV_PREFIX = "videos.v1.probe."
export const PROBE_MAX_RECORDS = 20_000

const probeVideoSchema = type({
	codec: type.enumerated(...MEDIA_CODECS).or("null"),
	fourcc: "string",
	codecString: "string | null",
	w: "number",
	h: "number",
	par: "number",
	rotation: "number",
	bitDepth: "number | null",
	transfer: "'sdr' | 'pq' | 'hlg'",
	"fps?": "number",
	"dv?": { profile: "number", compat: "number" }
})

const coverSchema = type({ offset: "number", size: "number", mime: "string" })

const videoProbeSchema = type({
	v: "1",
	container: type.enumerated(...PROBE_CONTAINERS),
	durationSec: "number | null",
	index: type.enumerated(...PROBE_INDEXES).or("null"),
	video: probeVideoSchema.or("null"),
	audio: type({
		id: "number",
		codec: type.enumerated(...MEDIA_CODECS).or("null"),
		codecString: "string | null",
		ch: "number | null",
		rate: "number | null",
		lang: "string | null",
		name: "string | null",
		def: "boolean",
		forced: "boolean",
		commentary: "boolean"
	}).array(),
	subs: type({
		id: "number",
		codecId: "string",
		lang: "string | null",
		name: "string | null",
		def: "boolean",
		forced: "boolean",
		hi: "boolean"
	}).array(),
	chapters: type({ t: "number", "end?": "number", title: "string | null", "skipType?": "number" }).array(),
	cover: coverSchema.or("null"),
	// Absent from a record written before landscape covers were read.
	"coverLand?": coverSchema.or("null"),
	partial: "boolean"
})

// One file's probe, merged across the tiers read so far, keyed by its uuid (a content change rotates
// it). `probe` null is a file that is no container the probe reads. Playability is never stored: it
// depends on the browser asking, decided at play time.
export const probeRecordSchema = type({
	probe: videoProbeSchema.or("null"),
	tiers: { card: "boolean", full: "boolean", cover: "boolean" },
	at: "number",
	// PROBE_REVISION of the probe that wrote it; absent from the records before it.
	"rev?": "number"
})

export type ProbeRecord = typeof probeRecordSchema.infer

// The probe as it reads now. Revision 2: transport streams, and Matroska's landscape cover. Revision 3: Ogg, AVI, FLV,
// ASF and MPEG program streams, and the 3GPP codecs (H.263, AMR). Revision 4: MPEG audio layers I and II (MP1, MP2).
// Revision 5: the picture's frame rate. Revision 6: PCM, MPEG-1/2 and VC-1 names, a fragmented MP4's duration, the rate of
// an MP4 timed in whole milliseconds, an AVI's H.264 configuration and picture spacing, an FLV's last tag and unannounced
// streams, and a program stream's sound that starts inside a frame. A record from before keeps answering unless it is one
// this probe would read differently (outdatedRecord).
export const PROBE_REVISION = 6

// The last revision that reads covers otherwise: a no-cover verdict since then stands.
export const COVERS_REVISION = 5

const TRANSPORT_STREAM_EXTENSIONS: ReadonlySet<string> = new Set(["ts", "mts", "m2ts", "m2t"])

// The probe's containers revision 3 first read.
const REVISION_3_CONTAINERS: ReadonlySet<ProbeContainer> = new Set(["ogg", "avi", "flv", "asf", "ps"])
// The 3GPP names, whose AMR and H.263 sample entries revision 3 names.
const THREE_GPP_EXTENSIONS: ReadonlySet<string> = new Set(["3gp", "3g2"])
// The types a transport stream's or Matroska file's unnamed picture was stored under that revision 6 names.
const REVISION_6_PICTURES: ReadonlySet<string> = new Set(["mp1v", "mp2v", "vc-1", "V_MPEG1", "V_MPEG2", "V_MS/VFW/FOURCC"])

function extensionOfName(name: string | null): string | null {
	const dot = name === null ? -1 : extensionStart(name)

	return name === null || dot === -1 ? null : name.slice(dot + 1).toLowerCase()
}

// A record a probe now would answer otherwise, by the revision that changed the answer: before 2, no container for a
// transport stream's name, or a Matroska cover read that never looked for the landscape one; before 3, no container
// for a name the new walkers read, or a 3GPP file's track whose codec its sample entries now name; before 4, a
// transport stream's or Matroska file's audio track with no codec, which MP1 or MP2 now names; before 5, a full read
// of a picture without a frame rate, which the player times frame-based subtitles and .edl entries by (read again
// once, when the player or the detail page asks); before 6, what misreadBefore6 says.
function outdatedRecord(record: ProbeRecord, tier: ProbeTier, nameOf: () => string | null): boolean {
	const revision = record.rev ?? 1
	const probe = record.probe

	if (revision >= PROBE_REVISION) {
		return false
	}

	if (probe === null) {
		const extension = extensionOfName(nameOf())

		if (extension === null) {
			return false
		}

		const walker = VIDEO_CONTAINERS.get(extension)?.probe

		return (
			(revision < 2 && TRANSPORT_STREAM_EXTENSIONS.has(extension)) ||
			(revision < 3 && walker !== undefined && REVISION_3_CONTAINERS.has(walker))
		)
	}

	if (revision < 2 && tier !== "card" && outdatedCover(record)) {
		return true
	}

	if (revision < 6 && misreadBefore6(probe, tier)) {
		return true
	}

	if (revision < 5 && tier === "full" && probe.video !== null && probe.video.fps === undefined) {
		return true
	}

	// Revision 4 names MP1 and MP2, in transport streams and in Matroska (A_MPEG/L1, A_MPEG/L2).
	if (probe.container === "ts" || probe.container === "mkv" || probe.container === "webm") {
		return revision < 4 && probe.audio.some(audio => audio.codec === null)
	}

	if (revision >= 3 || probe.container !== "mp4" || (probe.video?.codec !== null && probe.audio.every(audio => audio.codec !== null))) {
		return false
	}

	const extension = extensionOfName(nameOf())

	return extension !== null && THREE_GPP_EXTENSIONS.has(extension)
}

// A rate read from one frame duration of whole milliseconds, which a Matroska source's rounded timestamps leave in an MP4:
// 1000/42 for 23.976. At 25 and 50 fps the duration is one.
function wholeMillisecondRate(fps: number): boolean {
	const millis = 1000 / fps

	return fps !== 25 && fps !== 50 && Math.abs(millis - Math.round(millis)) < 1e-6
}

// Whether revision 6 reads what this record holds otherwise. The duration and rate of an MP4 wait for a full request.
function misreadBefore6(probe: NonNullable<ProbeRecord["probe"]>, tier: ProbeTier): boolean {
	const { container, video, audio, index } = probe
	const unnamedAudio = audio.some(track => track.codec === null)
	// In an MP4, a fragmented one without a usable mfra.
	const timedWithoutIndex = index === "none" && probe.durationSec !== null

	switch (container) {
		case "mp4":
		case "mov":
			return (
				unnamedAudio ||
				(tier === "full" &&
					(index === "mfra" || timedWithoutIndex || (video?.fps !== undefined && wholeMillisecondRate(video.fps))))
			)
		case "mkv":
		case "webm":
			return unnamedAudio || (video?.codec === null && REVISION_6_PICTURES.has(video.fourcc))
		case "ts":
			return video?.codec === null && REVISION_6_PICTURES.has(video.fourcc)
		case "avi":
			// Above 240 it is the rate of a stream copy's time base, not of its pictures.
			return (video?.codec === "h264" && video.codecString === null) || (tier === "full" && (video?.fps ?? 0) > 240)
		case "flv":
			return video === null || audio.length === 0 || timedWithoutIndex
		case "ps":
			return audio.some(track => track.codec === null || track.ch === null)
		default:
			return false
	}
}

function outdatedCover(record: ProbeRecord): boolean {
	const probe = record.probe

	return record.rev === undefined && probe !== null && probe.container === "mkv" && probe.cover !== null && probe.coverLand === undefined
}

// Whether `record` already answers a request for `tier` of the file `nameOf` names (null where unknown; asked
// only of an old record without a probe): the full tier holds the card's fields and the cover.
export function recordSatisfies(record: ProbeRecord, tier: ProbeTier, nameOf: () => string | null = () => null): boolean {
	if (outdatedRecord(record, tier, nameOf)) {
		return false
	}

	return record.probe === null || record.tiers[tier] || record.tiers.full
}

// `existing` with one tier's result folded in. A full read replaces everything; a cover read holds the
// card's fields too, so it answers both; a card keeps the covers already found. Either replaces an outdated full read's
// chapters and track names too, so the full tier is read again when asked for. A record without a probe read nothing a new
// one could keep.
export function mergeProbe(existing: ProbeRecord | null, tier: ProbeTier, probe: VideoProbe | null, at: number): ProbeRecord {
	const kept = existing?.probe === null ? null : existing

	if (probe === null) {
		return { probe: null, tiers: { card: true, full: true, cover: true }, at, rev: PROBE_REVISION }
	}

	if (tier === "full") {
		return { probe, tiers: { card: true, full: true, cover: true }, at, rev: PROBE_REVISION }
	}

	if (tier === "cover") {
		return { probe, tiers: { card: true, full: false, cover: true }, at, rev: PROBE_REVISION }
	}

	// Covers read before the landscape one was looked for are read again by the next cover request.
	const coversCurrent = kept === null || !outdatedCover(kept)

	return {
		probe: { ...probe, cover: kept?.probe?.cover ?? null, coverLand: kept?.probe?.coverLand ?? null },
		tiers: { card: true, full: false, cover: kept?.tiers.cover === true && coversCurrent },
		at,
		rev: PROBE_REVISION
	}
}

// Whether a request at `rank` may start a probe, with `started` probes already started this session.
export function mayStartProbe(rank: number, started: number): boolean {
	return rank <= PROBE_RANK.explicit || started < PROBE_SESSION_SOFT_CAP
}
