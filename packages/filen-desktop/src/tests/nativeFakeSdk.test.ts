import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { packageDir } from "../../scripts/paths.ts"
import { fakeSdk } from "./nativeFakes.ts"

// The addon registers its enums at load, so their numbers are read off the installed typings, which mirror them.
function declaredEnum(name: string): Record<string, number> {
	const typings = readFileSync(path.join(packageDir, "node_modules", "@filen", "sdk-rs", "node", "index.d.ts"), "utf8")
	const body = new RegExp(`export declare enum ${name} \\{([^}]*)\\}`).exec(typings)?.[1]

	if (body === undefined) {
		throw new Error(`no enum ${name} in the typings`)
	}

	return Object.fromEntries(Array.from(body.matchAll(/^\s*(\w+) = (\d+),?$/gm), match => [match[1] ?? "", Number(match[2])]))
}

describe("the fake addon", () => {
	it("numbers the problem causes as the typings do", () => {
		expect(fakeSdk.SyncProblemCause).toEqual(declaredEnum("SyncProblemCause"))
	})

	it("numbers the failure steps as the typings do", () => {
		expect(fakeSdk.SyncFailureStep).toEqual(declaredEnum("SyncFailureStep"))
	})

	it("numbers the error kinds it lists as the typings do", () => {
		const declared = declaredEnum("ErrorKind")

		expect(Object.fromEntries(Object.keys(fakeSdk.ErrorKind).map(name => [name, declared[name]]))).toEqual(fakeSdk.ErrorKind)
	})
})
