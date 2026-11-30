import { type } from "arktype"
import { STABLE_VERSION } from "./layout.ts"

// Absent stagingPercentage means the version is fully rolled out.
const releasePointer = type({
	version: STABLE_VERSION,
	"stagingPercentage?": "0 <= number.integer <= 100",
	"+": "reject"
})

export type ReleasePointer = typeof releasePointer.infer

export function parsePointer(text: string): ReleasePointer | null {
	let json: unknown

	try {
		json = JSON.parse(text)
	} catch {
		return null
	}

	const pointer = releasePointer(json)

	return pointer instanceof type.errors ? null : pointer
}
