import { randomUUID } from "node:crypto"
import type { DesktopOfflineEntry, DesktopOfflineItem } from "@filen/shared/desktop"
import { type } from "arktype"
import { describe, expect, test } from "vitest"
import type { OfflineEngine } from "../native/offline/engine.ts"
import { offlineOps } from "../native/offline/ops.ts"
import { OFFLINE_OPS } from "../shared/nativeProtocol.ts"

function entry(overrides: Partial<DesktopOfflineEntry> = {}): DesktopOfflineEntry {
	const uuid = randomUUID()

	return {
		uuid,
		root: uuid,
		parentUuid: null,
		kind: "file",
		name: "a.txt",
		path: "",
		size: 1,
		mime: "text/plain",
		lastModified: 1,
		created: 1,
		timestamp: 1,
		color: null,
		stableUuid: null,
		stored: true,
		...overrides
	}
}

function item(overrides: Partial<DesktopOfflineItem> = {}): DesktopOfflineItem {
	return {
		uuid: randomUUID(),
		kind: "file",
		scope: "own",
		name: "a.txt",
		parentUuid: null,
		markedAt: 1,
		state: "ready",
		error: null,
		size: 1,
		files: 1,
		storedFiles: 1,
		stableUuid: null,
		...overrides
	}
}

describe("offline ops", () => {
	test("a row main's schema would refuse is left out of the reply, with a log", async () => {
		const good = entry()
		const bad = entry({ lastModified: -1 })
		const warnings: string[] = []
		const engine = {
			list: () => [good, bad],
			search: () => [bad, good],
			items: () => [item({ name: "x".repeat(5_000) }), item()]
		} as unknown as OfflineEngine
		const ops = offlineOps(engine, Promise.resolve(), { warn: message => warnings.push(message) })

		await Promise.resolve()

		const listed = await ops.offlineList({ uuid: randomUUID() })
		const searched = await ops.offlineSearch({ query: "a", limit: 10, within: null })
		const items = await ops.offlineItems({})

		expect(listed).toEqual({ entries: [good] })
		expect(searched).toEqual({ entries: [good] })
		expect(items.items).toHaveLength(1)
		expect(OFFLINE_OPS.offlineList.result(listed)).not.toBeInstanceOf(type.errors)
		expect(OFFLINE_OPS.offlineItems.result(items)).not.toBeInstanceOf(type.errors)
		expect(warnings).toEqual([
			"offline: 1 entries left out of a reply: not valid for the protocol",
			"offline: 1 entries left out of a reply: not valid for the protocol",
			"offline: 1 items left out of a reply: not valid for the protocol"
		])
	})
})
