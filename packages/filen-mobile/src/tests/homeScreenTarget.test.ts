import { describe, it, expect } from "vitest"
import { parseTargetId, targetId, targetPathname, type HomeScreenTarget } from "@/features/homeScreen/homeScreenTarget"

const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e"

describe("home screen targets", () => {
	it.each<[HomeScreenTarget["kind"], string]>([
		["note", `/note/${uuid}`],
		["chat", `/chat/${uuid}`],
		["directory", `/tabs/drive/${uuid}`]
	])("round-trips a %s and knows its screen", (kind, pathname) => {
		const target = { kind, uuid }

		// Pinned shortcuts outlive app updates, so the id format is fixed.
		expect(targetId(target)).toBe(`${kind}:${uuid}`)
		expect(parseTargetId(targetId(target))).toEqual(target)
		expect(targetPathname(target)).toBe(pathname)
	})

	it.each(["", "note", `file:${uuid}`, `note:${uuid}/x`, `note:../${uuid}`, "note:abc", `x note:${uuid}`])("rejects %j", id => {
		expect(parseTargetId(id)).toBeNull()
	})
})
