import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { parseRecordLine } from "../fingerprint"
import { metaFingerprint, openResults, readMeta, writeMeta, type Meta } from "../resultsFile"

let dir: string

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "filen-assistant-eval-"))
})

afterEach(async () => {
	await rm(dir, { recursive: true, force: true })
})

describe("openResults", () => {
	const fingerprints = new Map(["a", "b", "c"].map(id => [id, `f-${id}`]))
	const record = (caseId: string) => ({ caseId, fingerprint: `f-${caseId}`, transcript: "text" })
	const line = (caseId: string) => JSON.stringify(record(caseId))

	async function resume(path: string): Promise<(string | null)[]> {
		const results = await openResults(path, fingerprints)

		for (const caseId of [...fingerprints.keys()].filter(id => !results.done.has(id))) {
			await results.append(record(caseId))
		}

		const lines = (await readFile(path, "utf8")).split("\n")

		expect(lines.pop()).toBe("")

		return lines.map(text => parseRecordLine<{ caseId: string }>(text)?.caseId ?? null)
	}

	it("starts a file, and leaves out what it already holds", async () => {
		const path = join(dir, "main-loop.jsonl")

		expect(await resume(path)).toEqual(["a", "b", "c"])
		expect(await resume(path)).toEqual(["a", "b", "c"])
	})

	it("keeps every resumed record apart from a line cut short", async () => {
		const path = join(dir, "main-loop.jsonl")

		await writeFile(path, `${line("a")}\n${line("b").slice(0, 30)}`)
		expect(await resume(path)).toEqual(["a", null, "b", "c"])
	})

	it("keeps a last record that lacks only its line break", async () => {
		const path = join(dir, "main-loop.jsonl")

		await writeFile(path, `${line("a")}\n${line("b")}`)
		expect(await resume(path)).toEqual(["a", "b", "c"])
	})

	it("measures a case of another fingerprint again", async () => {
		const path = join(dir, "main-loop.jsonl")

		await writeFile(path, `${JSON.stringify({ ...record("a"), fingerprint: "old" })}\n`)
		expect((await openResults(path, fingerprints)).done).toEqual(new Set())
	})
})

describe("meta.json", () => {
	const settings = { key: "m:abc:{}", contextSize: 8192, sequences: 3 }
	const meta: Meta = {
		model: "m",
		...settings,
		fingerprint: metaFingerprint(settings),
		gpu: "metal",
		loadMs: 1,
		rssAfterLoadBytes: 2,
		peakRssBytes: 3,
		vramAfterLoadBytes: 4,
		modelSizeBytes: 5,
		specialTokenCount: 6,
		updated: "2026-01-01T00:00:00.000Z"
	}

	it("reads back what was written, whole", async () => {
		const path = join(dir, "meta.json")

		await writeMeta(path, { ...meta, peakRssBytes: 1 })
		await writeMeta(path, meta)
		expect(await readMeta(path, settings.key)).toEqual(meta)
		expect(await readdir(dir)).toEqual(["meta.json"])
	})

	it("ignores one of other sources, settings or weights, a damaged one and none", async () => {
		const path = join(dir, "meta.json")

		expect(await readMeta(path, settings.key)).toEqual({})

		await writeMeta(path, meta)
		expect(await readMeta(path, "m:def:{}")).toEqual({})

		await writeMeta(path, { ...meta, fingerprint: "0000000000000000" })
		expect(await readMeta(path, settings.key)).toEqual({})

		await writeMeta(path, { ...meta, contextSize: 4096 })
		expect(await readMeta(path, settings.key)).toEqual({})

		for (const text of ["null", "{}", JSON.stringify(meta).slice(0, 40)]) {
			await writeFile(path, text)
			expect(await readMeta(path, settings.key)).toEqual({})
		}
	})
})
