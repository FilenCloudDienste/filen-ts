// The name an uploaded entry takes in the drive, from the SDK's own name rules (filen-sdk-rs fs/name), which each
// platform injects from its binding.
export interface SdkNameRules {
	// parseName: the NFC form the SDK stores an accepted name under; null for a name it refuses.
	parse: (name: string) => string | null
	// encodeName: the reversible stand-in for a refused name (":" → "："); null when none fits (empty, over 255 bytes).
	encode: (name: string) => string | null
}

// An accepted name as the SDK stores it, else its encoded stand-in, else null. Never encodes an accepted name:
// a valid fullwidth "：" stays as it is.
export function canonicalUploadName(name: string, rules: SdkNameRules): string | null {
	return rules.parse(name) ?? rules.encode(name)
}

// What the OS writes beside a user's files and an upload leaves out: macOS's custom-icon file, whose name ends in a
// carriage return. The SDK's sync ignore list (DEFAULT_IGNORE_PATTERNS) is not exported to wasm and lacks it.
const OS_JUNK_NAMES: ReadonlySet<string> = new Set(["Icon\r"])

export function isOsJunkName(name: string): boolean {
	return OS_JUNK_NAMES.has(name)
}

// `skip`: left out silently, counted nowhere. `invalid`: no name fits; uploaded under its own, the SDK refuses it.
export type UploadName = { kind: "skip" } | { kind: "name"; name: string } | { kind: "invalid" }

// `rules` may be a canonicalUploadName the caller memoizes.
export function resolveUploadName(
	name: string,
	rules: SdkNameRules | ((name: string) => string | null),
	isIgnored: (name: string) => boolean = isOsJunkName
): UploadName {
	if (isIgnored(name)) {
		return { kind: "skip" }
	}

	const canonical = typeof rules === "function" ? rules(name) : canonicalUploadName(name, rules)

	return canonical === null ? { kind: "invalid" } : { kind: "name", name: canonical }
}
