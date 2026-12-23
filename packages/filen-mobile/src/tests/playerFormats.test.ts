import { describe, it, expect, vi } from "vitest"
import { isUndecodable } from "@/features/audio/playerFormats"
import { driveFileItem } from "@/tests/fixtures/driveItems"
import type { DriveItemFileExtracted } from "@/types"

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const undecodable = (name: string, mime?: string): boolean => isUndecodable(driveFileItem("file", "uuid", name, mime) as DriveItemFileExtracted)

describe("isUndecodable", () => {
	it.each([
		["song.wma", "audio/x-ms-wma"],
		["SONG.WMA", undefined],
		["song.mid", "audio/midi"],
		["song.kar", undefined],
		["song.xm", undefined],
		["song.mod", undefined]
	])("%s (%s) has no decoder", (name, mime) => {
		expect(undecodable(name, mime)).toBe(true)
	})

	it.each([
		["song.mp3", "audio/mpeg"],
		// Left out of the preview's list, but each plays on at least one platform.
		["song.ac3", undefined],
		["song.eac3", undefined],
		["ringtone.m4r", undefined],
		["song.au", undefined],
		["song.w64", undefined],
		["song.awb", undefined],
		["song.mka", undefined],
		["song.weba", "audio/webm"],
		["song.3gp", "audio/3gpp"],
		// The player's error tells for these.
		["song.ogg", "audio/ogg"],
		["song.dts", undefined],
		// The stored type says it is something else.
		["song.wma", "audio/mpeg"]
	])("%s (%s) is tried", (name, mime) => {
		expect(undecodable(name, mime)).toBe(false)
	})

	it("an undecryptable file is not judged", () => {
		expect(isUndecodable({ type: "file", data: { uuid: "uuid", decryptedMeta: null } } as unknown as DriveItemFileExtracted)).toBe(false)
	})
})
