import { appendFile, readFile, rename, writeFile } from "node:fs/promises"
import { caseFingerprint, parseRecordLine } from "./fingerprint"

// What a run leaves on disk per model: a JSONL file per suite and preset, and meta.json. A run may end at any point.

export type ResultsFile = {
	// Cases already measured against the current prompts, tools and case definition.
	done: ReadonlySet<string>
	append: (record: object) => Promise<void>
}

export async function openResults(path: string, fingerprints: ReadonlyMap<string, string>): Promise<ResultsFile> {
	const text = await readFile(path, "utf8").catch(() => "")
	const done = new Set(
		text
			.split("\n")
			.filter(line => line.length > 0)
			.flatMap(line => {
				const record = parseRecordLine<{ caseId: string; fingerprint?: string }>(line)

				return record !== null && record.fingerprint !== undefined && record.fingerprint === fingerprints.get(record.caseId)
					? [record.caseId]
					: []
			})
	)
	// A last line cut short stays a line of its own, which every reader skips.
	let separator = text.length > 0 && !text.endsWith("\n") ? "\n" : ""

	return {
		done,
		append: async record => {
			await appendFile(path, `${separator}${JSON.stringify(record)}\n`)
			separator = ""
		}
	}
}

export type Meta = {
	model: string
	key: string
	fingerprint: string
	gpu: string | false
	contextSize: number
	sequences: number
	loadMs: number
	rssAfterLoadBytes: number
	peakRssBytes: number
	vramAfterLoadBytes: number
	modelSizeBytes: number
	specialTokenCount: number
	updated: string
}

// What the figures belong to: engine, sources, weights and context, as a record's fingerprint.
export function metaFingerprint({ key, contextSize, sequences }: { key: string; contextSize: number; sequences: number }): string {
	return caseFingerprint({ modelId: key, item: { contextSize, sequences } })
}

// Empty when missing, damaged or measured with anything but the current sources and weights (`key`: modelKey).
export async function readMeta(path: string, key: string): Promise<Partial<Meta>> {
	const meta = parseRecordLine<Partial<Meta>>(await readFile(path, "utf8").catch(() => ""))

	if (meta?.contextSize === undefined || meta.sequences === undefined) {
		return {}
	}

	return meta.fingerprint === metaFingerprint({ key, contextSize: meta.contextSize, sequences: meta.sequences }) ? meta : {}
}

// Never half written: a run is often stopped while it writes.
export async function writeMeta(path: string, meta: Meta): Promise<void> {
	const temporary = `${path}.tmp`

	await writeFile(temporary, `${JSON.stringify(meta, null, "\t")}\n`)
	await rename(temporary, path)
}
