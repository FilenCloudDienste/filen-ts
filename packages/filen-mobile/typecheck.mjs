#!/usr/bin/env node

// Typechecks the app with TypeScript 7 (the "typescript7" alias; "typescript" stays on 6 for ts-node, which loads
// app.config.ts). Packages that ship .ts sources get checked as part of the program, so diagnostics in files under
// node_modules are dropped and only the app's own decide the exit code.
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"

const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript7/package.json")), "bin", "tsc")
const result = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json", "--noEmit", "--incremental", "--pretty", "false"], {
	encoding: "utf8",
	maxBuffer: 256 * 1024 * 1024
})

if (result.error) {
	throw result.error
}

// One diagnostic is its first line ("file(line,col): error TS…" or a global "error TS…") plus the indented lines
// that continue it.
const diagnostics = []

for (const line of result.stdout.split("\n")) {
	if (line.length === 0) {
		continue
	}

	if (/^\s/.test(line) && diagnostics.length > 0) {
		diagnostics[diagnostics.length - 1].push(line)
	} else {
		diagnostics.push([line])
	}
}

const own = diagnostics.filter(([first]) => !/^[^(]*node_modules/.test(first))
const files = new Set(own.map(([first]) => /^(.+?)\(\d+,\d+\)/.exec(first)?.[1]).filter(file => file !== undefined))

for (const diagnostic of own) {
	console.log(diagnostic.join("\n"))
}

process.stderr.write(result.stderr)

if (own.length > 0) {
	console.log(`\nFound ${own.length} error${own.length === 1 ? "" : "s"} in ${files.size} file${files.size === 1 ? "" : "s"}.`)
}

// A run that only found errors under node_modules passes; one that tsc did not finish (killed by a signal, out of
// memory, any other crash: a status other than TypeScript 7's 1 for "errors found", or a stack on stderr) fails.
const finished = result.signal === null && (result.status === 0 || (result.status === 1 && diagnostics.length > 0 && result.stderr.length === 0))

process.exit(own.length === 0 && finished ? 0 : 1)
