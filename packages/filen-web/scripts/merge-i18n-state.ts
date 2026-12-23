// Carries what main gained since the open translation PR was built into that PR's files, which the workflow has put in
// src/locales. Run by .github/workflows/i18n-translate-reusable.yml before the pipeline; translates nothing.
//
// Usage: tsx scripts/merge-i18n-state.ts <base locales dir> <main locales dir>
// (the locales directory at the commit the PR was built on, and at the commit being translated)

import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { mergeLocaleFiles } from "@filen/shared/tooling/i18n"
import { EN_CATALOGS } from "@/lib/i18n/catalog"

const [baseDir, mainDir] = process.argv.slice(2)

if (baseDir === undefined || mainDir === undefined) {
	throw new Error("Usage: merge-i18n-state.ts <base locales dir> <main locales dir>")
}

const prDir = join(fileURLToPath(new URL("..", import.meta.url)), "src", "locales")

console.log(
	mergeLocaleFiles({ english: EN_CATALOGS, baseDir, mainDir, prDir })
		? "[merge-i18n-state] merged main's changes into the PR's files"
		: "[merge-i18n-state] a snapshot is missing: keeping the PR's files as they are"
)
