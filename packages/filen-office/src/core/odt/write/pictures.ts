import type { PartBytes, ZipArchive } from "../../opc/index"
import { RtfAborted, type RtfJob } from "../../rtf/turns"
import { runSliced, sliceClock, type SliceClock } from "../../slicing"
import { concatBytes } from "../../xml/bytes"
import { decodeCharacterData, decodeUtf8 } from "../../xml/index"

// The pictures an edit let go of: entries of the source its content.xml or styles.xml names that nothing in the written
// package does.

// Where producers keep pictures: Pictures/ (LibreOffice), media/ (Word).
const PICTURE_ENTRY = /^(?:Pictures|media)\/[^/]+$/u
// The entry a value ends in, whatever it is relative to ("./Pictures/a.png", an object's "../Pictures/a.png").
const PICTURE_PATH = /(?:^|\/)((?:Pictures|media)\/[^/]+)$/u
const MANIFEST = "META-INF/manifest.xml"
const OWN_STREAMS: ReadonlySet<string> = new Set(["content.xml", "styles.xml", "meta.xml", "settings.xml", MANIFEST])
const TAG_OPEN = 0x3c
const EQUALS = 0x3d
// Attributes read between two chances of a turn.
const ATTRIBUTE_BATCH = 1024

// `read()`, or `other` where the value is not written as it reads.
function readOr(read: () => string, other: string): string {
	try {
		return read()
	} catch {
		return other
	}
}

// Adds the picture entries the attributes of `markup` name to `into`, as written and percent-decoded. Any attribute:
// forms name theirs in form:image-data, not in an href.
function* addNamed(markup: Uint8Array, into: Set<string>): Generator<void, void> {
	let read = 0

	for (let at = markup.indexOf(EQUALS); at >= 0; at = markup.indexOf(EQUALS, at)) {
		if (++read % ATTRIBUTE_BATCH === 0) yield

		let open = at + 1

		while (isSpace(markup[open])) open++

		const quote = markup[open]

		at = open

		if (quote !== 0x22 && quote !== 0x27) continue

		let close = open + 1
		let path = false

		for (; close < markup.length; close++) {
			const byte = markup[close]

			if (byte === quote || byte === TAG_OPEN) break
			// A slash, or a reference that may stand for one.
			if (byte === 0x2f || byte === 0x26) path = true
		}

		// Text, not an attribute (a value holds no "<").
		if (markup[close] !== quote) continue

		at = close + 1

		if (!path) continue

		const value = readOr(() => decodeCharacterData(markup, open + 1, close, true), decodeUtf8(markup, open + 1, close))
		const entry = PICTURE_PATH.exec(value)?.[1]

		if (entry !== undefined) into.add(entry).add(readOr(() => decodeURIComponent(entry), entry))
	}
}

function isSpace(byte: number | undefined): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

// Adds the picture entries a stream names to `into`; false when it is UTF-16 (what it names is not read). Its chunks
// are read tag by tag, so a tag two of them share is read whole.
async function readNamed(
	chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
	into: Set<string>,
	clock: SliceClock | undefined
): Promise<boolean> {
	// The bytes from the last "<" on, joined once the next one is found. Copies: a chunk lasts until the next.
	let held: Uint8Array[] = []

	for await (const chunk of chunks) {
		if (held.length === 0 && (chunk[0] === 0 || chunk[1] === 0 || (chunk[0] ?? 0) >= 0xfe)) return false

		const first = chunk.indexOf(TAG_OPEN)

		if (first < 0) {
			held.push(chunk.slice())
		} else {
			const last = chunk.lastIndexOf(TAG_OPEN)

			if (held.length > 0) await runSliced(addNamed(concatBytes([...held, chunk.subarray(0, first)]), into), clock)

			await runSliced(addNamed(chunk.subarray(first, last), into), clock)
			held = [chunk.slice(last)]
		}

		if (clock?.due === true) await clock.pause()
	}

	await runSliced(addNamed(concatBytes(held), into), clock)

	return true
}

// What the source's content.xml and styles.xml name: the same for each of its saves.
const sourceNames = new WeakMap<ZipArchive, ReadonlySet<string>>()

// The entries of `source` a save writing `content` and `styles` (undefined: the source's) leaves out, each with its
// manifest entry. One already unnamed in the source stays, and so does one an embedded object names or the manifest
// lists in another spelling.
export async function releasedPictures(
	source: ZipArchive,
	content: PartBytes,
	styles: PartBytes | undefined,
	job: RtfJob | undefined
): Promise<string[]> {
	const pictures = source.entries.map(entry => entry.name).filter(name => PICTURE_ENTRY.test(name))

	if (pictures.length === 0) return []

	const clock = job === undefined ? undefined : sliceClock(job.aborting)
	const named = new Set<string>()
	const left = (): string[] => pictures.filter(name => !named.has(name))
	const stored = async (name: string, into: Set<string>): Promise<boolean> => {
		const entry = source.get(name)

		return entry === undefined || readNamed(source.stream(entry, clock), into, clock)
	}
	const written = (part: PartBytes): Promise<boolean> => readNamed(part instanceof Uint8Array ? [part] : part.chunks(), named, clock)

	if (!(await written(content)) || left().length === 0) return []
	if (!(await (styles === undefined ? stored("styles.xml", named) : written(styles))) || left().length === 0) return []

	let before = sourceNames.get(source)

	if (before === undefined) {
		const names = new Set<string>()

		await stored("content.xml", names)
		await stored("styles.xml", names)
		before = names
		sourceNames.set(source, before)
	}

	const had = before
	const released = (): string[] => left().filter(name => had.has(name))

	if (released().length === 0) return []

	for (const { name } of source.entries) {
		if (!name.endsWith(".xml") || OWN_STREAMS.has(name)) continue

		try {
			if (!(await stored(name, named))) return []
		} catch (error) {
			if (error instanceof RtfAborted) throw error

			// A stream that does not read may name any of them.
			return []
		}
	}

	const entry = source.get(MANIFEST)
	const manifest = entry === undefined ? "" : decodeUtf8(await source.read(entry))

	return released().filter(name => manifest.includes(`full-path="${name}"`))
}
