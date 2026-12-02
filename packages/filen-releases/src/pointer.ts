import { type } from "arktype"
import { STABLE_VERSION } from "./layout.ts"

// Absent stagingPercentage means the version is fully rolled out.
const releasePointer = type({
	version: STABLE_VERSION,
	"stagingPercentage?": "0 <= number.integer <= 100",
	"+": "reject"
})

export type ReleasePointer = typeof releasePointer.infer

const androidPointer = type({
	version: STABLE_VERSION,
	versionCode: "number.safe & number.integer >= 1",
	certificateSha256: /^[0-9a-f]{64}$/,
	"+": "reject"
})

export type AndroidPointer = typeof androidPointer.infer

function parseWith<T>(validate: (json: unknown) => T | type.errors, text: string): T | null {
	let json: unknown

	try {
		json = JSON.parse(text)
	} catch {
		return null
	}

	const pointer = validate(json)

	return pointer instanceof type.errors ? null : pointer
}

export function parsePointer(text: string): ReleasePointer | null {
	return parseWith(releasePointer, text)
}

export function parseAndroidPointer(text: string): AndroidPointer | null {
	return parseWith(androidPointer, text)
}
