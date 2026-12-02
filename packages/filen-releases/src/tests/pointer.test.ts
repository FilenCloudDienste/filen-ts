import { describe, expect, it } from "vitest"
import { parseAndroidPointer, parsePointer } from "../pointer.ts"

describe("parsePointer", () => {
	it("reads both pointer forms", () => {
		expect(parsePointer('{"version":"4.0.1"}\n')).toEqual({ version: "4.0.1" })
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":10}\n')).toEqual({ version: "4.0.1", stagingPercentage: 10 })
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":0}')).toEqual({ version: "4.0.1", stagingPercentage: 0 })
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":100}')).toEqual({ version: "4.0.1", stagingPercentage: 100 })
	})

	it("returns null for anything else", () => {
		expect(parsePointer("")).toBeNull()
		expect(parsePointer("{")).toBeNull()
		expect(parsePointer("null")).toBeNull()
		expect(parsePointer('"4.0.1"')).toBeNull()
		expect(parsePointer('{"version":"4.0"}')).toBeNull()
		expect(parsePointer('{"version":"4.0.1-beta.1"}')).toBeNull()
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":101}')).toBeNull()
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":-1}')).toBeNull()
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":1.5}')).toBeNull()
		expect(parsePointer('{"version":"4.0.1","stagingPercentage":"10"}')).toBeNull()
		expect(parsePointer('{"version":"4.0.1","extra":true}')).toBeNull()
	})
})

describe("parseAndroidPointer", () => {
	const sha = "0123456789abcdef".repeat(4)

	it("reads the Android pointer", () => {
		expect(parseAndroidPointer(`{"version":"4.0.20","versionCode":420,"certificateSha256":"${sha}"}\n`)).toEqual({
			version: "4.0.20",
			versionCode: 420,
			certificateSha256: sha
		})
	})

	it("returns null for anything else", () => {
		expect(parseAndroidPointer('{"version":"4.0.20"}')).toBeNull()
		expect(parseAndroidPointer(`{"version":"4.0.20","versionCode":420,"certificateSha256":"${sha}","extra":1}`)).toBeNull()
		expect(parseAndroidPointer(`{"version":"4.0.20","versionCode":0,"certificateSha256":"${sha}"}`)).toBeNull()
		expect(parseAndroidPointer(`{"version":"4.0.20","versionCode":1.5,"certificateSha256":"${sha}"}`)).toBeNull()
		expect(parseAndroidPointer(`{"version":"4.0.20","versionCode":420,"certificateSha256":"${sha.toUpperCase()}"}`)).toBeNull()
		expect(parseAndroidPointer(`{"version":"4.0.20","versionCode":420,"certificateSha256":"${sha.slice(1)}"}`)).toBeNull()
		expect(parseAndroidPointer(`{"version":"4.0.20-rc.1","versionCode":420,"certificateSha256":"${sha}"}`)).toBeNull()
		expect(parseAndroidPointer("{")).toBeNull()
	})
})
