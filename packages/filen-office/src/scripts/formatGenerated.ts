import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { format, type FormatConfig } from "oxfmt"

// Generated source formatted the way `oxfmt` formats the file it is written to: with the nearest .oxfmtrc.json above
// it, which oxfmt's API does not look up itself. Its file-selection keys are not format options.
export async function formatGenerated(file: string, source: string): Promise<string> {
	const { $schema: _schema, ignorePatterns: _ignore, overrides: _overrides, ...options } = nearestConfig(dirname(file))
	const result = await format(file, source, options)

	if (result.errors.length > 0) {
		throw new Error(`oxfmt could not format ${file}: ${result.errors.map(error => error.message).join("; ")}`)
	}

	return result.code
}

function nearestConfig(directory: string): FormatConfig & { $schema?: string; ignorePatterns?: string[]; overrides?: unknown[] } {
	for (let at = directory; ; at = dirname(at)) {
		const path = join(at, ".oxfmtrc.json")

		if (existsSync(path)) {
			return JSON.parse(readFileSync(path, "utf8")) as FormatConfig
		}

		if (dirname(at) === at) {
			return {}
		}
	}
}
