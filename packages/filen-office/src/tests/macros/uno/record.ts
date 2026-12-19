import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { comparable, loadUnoSuite, UNO_FILE, type UnoProgram, type UnoResult } from "./suite"

// Records uno.json in LibreOffice (the manual step outside CI):
//
//   pnpm exec tsx src/tests/macros/uno/record.ts <path to soffice> [--write]
//
// It starts LibreOffice headless with a throwaway user profile (in the system temp directory, removed afterwards),
// installs one Basic module that builds each program's document (record.ts's fixture is uno.json's), runs the
// program on it with ThisComponent as that document, and writes every Debug.Print line and unhandled error to a file.
// It lists the programs whose recording differs from uno.json; --write stores the recording instead. Nothing here
// runs in CI or in the app.

const FIXTURE = [
	"Function NewDoc(host)",
	"Dim args(0) As New com.sun.star.beans.PropertyValue",
	'args(0).Name = "Hidden"',
	"args(0).Value = True",
	'If host = "calc" Then',
	'd = StarDesktop.loadComponentFromURL("private:factory/scalc", "_blank", 0, args())',
	'd.Sheets.insertNewByName("Sheet2", 1)',
	"s = d.Sheets.getByIndex(0)",
	"s.getCellByPosition(0, 0).setValue(1)",
	's.getCellByPosition(0, 1).setString("two")',
	"s.getCellByPosition(1, 0).setValue(2.5)",
	"Else",
	'd = StarDesktop.loadComponentFromURL("private:factory/swriter", "_blank", 0, args())',
	'd.Text.setString("Hello world" & Chr(13) & "Second paragraph")',
	"End If",
	"NewDoc = d",
	"End Function"
]

function basicString(text: string): string {
	return `"${text.replaceAll('"', '""')}"`
}

// One Sub per program, its ThisComponent the document NewDoc built and its Debug.Print a line of the output file.
export function recorderModule(programs: readonly UnoProgram[], outputPath: string): string {
	const lines = ["Dim f As Integer", "Dim oDoc As Object", "Sub P(v)", "Print #f, v", "End Sub", ...FIXTURE]

	programs.forEach((program, index) => {
		lines.push(`Sub S${index}()`, "On Error GoTo Failed")

		for (const line of program.source) {
			lines.push(line.replace(/\bThisComponent\b/g, "oDoc").replace(/\bDebug\.Print\b/g, "P"))
		}

		lines.push("Exit Sub", "Failed:", 'Print #f, "!error " & Err', "End Sub")
	})

	lines.push("Sub Main()", "f = FreeFile", `Open ${basicString(outputPath)} For Output As #f`)

	programs.forEach((program, index) => {
		lines.push(`Print #f, "=== ${index}"`, `oDoc = NewDoc("${program.host}")`, `S${index}`, "oDoc.close(True)")
	})

	lines.push("Close #f", "End Sub")

	return lines.join("\n") + "\n"
}

// The recorder's output file as one result per program.
export function parseRecording(text: string, count: number): UnoResult[] {
	const results: { output: string[]; error?: number }[] = []

	for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
		const marker = /^=== (\d+)$/.exec(line)

		if (marker !== null) {
			results.push({ output: [] })
			continue
		}

		const current = results.at(-1)

		if (current === undefined) {
			continue
		}

		const error = /^!error (\d+)$/.exec(line)

		if (error !== null) {
			current.error = Number(error[1])
		} else if (current.error === undefined) {
			current.output.push(line)
		}
	}

	if (results.length !== count) {
		throw new Error(`recorded ${results.length} programs of ${count}`)
	}

	// Print # ends every line, so the split leaves an empty line after the last program's output.
	const last = results.at(-1)

	if (last !== undefined && last.output.at(-1) === "") {
		last.output.pop()
	}

	return results.map(result => comparable(result))
}

function xmlText(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;")
}

function record(soffice: string, write: boolean): void {
	const suite = loadUnoSuite()
	const dir = mkdtempSync(join(tmpdir(), "filen-uno-record-"))

	try {
		const profile = pathToFileURL(join(dir, "profile")).href
		const output = join(dir, "recording.txt")

		execFileSync(soffice, ["--headless", "--terminate_after_init", `-env:UserInstallation=${profile}`], { stdio: "ignore" })

		const module = join(dir, "profile", "user", "basic", "Standard", "Module1.xba")

		if (!existsSync(module)) {
			throw new Error("LibreOffice did not create its Standard library")
		}

		writeFileSync(
			module,
			'<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE script:module PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "module.dtd">\n' +
				`<script:module xmlns:script="http://openoffice.org/2000/script" script:name="Module1" script:language="StarBasic">${xmlText(
					recorderModule(suite.programs, output)
				)}</script:module>\n`
		)
		execFileSync(soffice, ["--headless", "--norestore", `-env:UserInstallation=${profile}`, "macro:///Standard.Module1.Main"], {
			stdio: "ignore"
		})

		const recorded = parseRecording(readFileSync(output, "utf8"), suite.programs.length)
		let differences = 0

		const programs = suite.programs.map((program, index) => {
			const result = recorded[index] ?? { output: [] }

			if (JSON.stringify(result) !== JSON.stringify(comparable(program))) {
				differences++
				process.stdout.write(
					`${program.id}\n  uno.json:  ${JSON.stringify(comparable(program))}\n  recorded:  ${JSON.stringify(result)}\n`
				)
			}

			const { output: _output, error: _error, ...rest } = program

			return { ...rest, ...result }
		})

		process.stdout.write(`${differences} of ${suite.programs.length} programs differ\n`)

		if (write && differences > 0) {
			writeFileSync(UNO_FILE, JSON.stringify({ ...suite, programs }, null, "\t") + "\n")
		}
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

const [soffice, flag] = process.argv.slice(2)

if (soffice !== undefined && import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	record(soffice, flag === "--write")
}
