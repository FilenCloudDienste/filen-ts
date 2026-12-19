import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { strToU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { BASIC_EVENT_LIMIT, basicTriggerListed, basicTriggerTarget, parseScriptUrl, readBasicProject } from "../../core/macros/basic/odf"
import { MACRO_PROJECT_LIMITS } from "../../core/macros/limits"
import { locateMacroProject } from "../../core/macros/locate"
import type { MacroEventBinding, MacroProject, MacroProjectReadable, MacroSource } from "../../core/macros/types"
import { bytesSource } from "../../core/opc"
import { CORPUS_DIR } from "../corpusDir"

const LIBRARY_NS = 'xmlns:library="http://openoffice.org/2000/library"'
const DOCTYPE_LC = '<!DOCTYPE library:libraries PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "libraries.dtd">'
const DOCTYPE_MODULE = '<!DOCTYPE script:module PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "module.dtd">'

function libraries(...entries: string[]): Uint8Array {
	return strToU8(
		`<?xml version="1.0" encoding="UTF-8"?>${DOCTYPE_LC}<library:libraries ${LIBRARY_NS} xmlns:xlink="http://www.w3.org/1999/xlink">${entries.join("")}</library:libraries>`
	)
}

function library(name: string, extra = ""): string {
	return `<library:library library:name="${name}" library:link="false"${extra}/>`
}

function index(
	name: string,
	modules: readonly string[],
	attributes = 'library:readonly="false" library:passwordprotected="false"'
): Uint8Array {
	return strToU8(
		`<?xml version="1.0" encoding="UTF-8"?><library:library ${LIBRARY_NS} library:name="${name}" ${attributes}>${modules
			.map(module => `<library:element library:name="${module}"/>`)
			.join("")}</library:library>`
	)
}

function module(name: string, source: string, type = "normal", doctype = DOCTYPE_MODULE): Uint8Array {
	return strToU8(
		`<?xml version="1.0" encoding="UTF-8"?>${doctype}<script:module xmlns:script="http://openoffice.org/2000/script" script:name="${name}" script:language="StarBasic" script:moduleType="${type}">${source}</script:module>`
	)
}

function source(entries: Record<string, Uint8Array>): MacroSource {
	const map = new Map(Object.entries(entries))

	return {
		container: "odf",
		projectDigest: "",
		paths: [...map.keys()],
		read: path => Promise.resolve(map.get(path)),
		signatures: []
	}
}

const STANDARD: Record<string, Uint8Array> = {
	"Basic/script-lc.xml": libraries(library("Standard")),
	"Basic/Standard/script-lb.xml": index("Standard", ["Module1", "Helpers"]),
	"Basic/Standard/Module1.xml": module("Module1", "Sub Main\n  MsgBox &quot;Hi&quot;\nEnd Sub\n"),
	"Basic/Standard/Helpers.xml": module("Helpers", "Sub Help\nEnd Sub\n", "class")
}

function readable(project: MacroProject): MacroProjectReadable {
	if (!project.readable) {
		throw new Error(`expected a readable project, got: ${project.reason}`)
	}

	return project
}

function unreadableReason(project: MacroProject): string {
	if (project.readable) {
		throw new Error("expected an unreadable project")
	}

	return project.reason
}

const OFFICE_NS =
	'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:script="urn:oasis:names:tc:opendocument:xmlns:script:1.0" ' +
	'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0" ' +
	'xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:dom="http://www.w3.org/2001/xml-events" xmlns:ooo="http://openoffice.org/2004/office"'

function listener(event: string, target = "Standard.Module1.Main", query = "language=Basic&amp;location=document"): string {
	return `<script:event-listener script:language="ooo:script" script:event-name="${event}" xlink:href="vnd.sun.star.script:${target}?${query}" xlink:type="simple"/>`
}

function onShape(...listeners: string[]): string {
	return `<draw:custom-shape draw:name="Shape"><office:event-listeners>${listeners.join("")}</office:event-listeners></draw:custom-shape>`
}

function onButton(...listeners: string[]): string {
	return `<form:button form:name="Button"><office:event-listeners>${listeners.join("")}</office:event-listeners></form:button>`
}

function content(body: string, scripts = ""): Uint8Array {
	return strToU8(
		`<?xml version="1.0" encoding="UTF-8"?><office:document-content ${OFFICE_NS}><office:scripts><office:event-listeners>${scripts}</office:event-listeners></office:scripts><office:body>${body}</office:body></office:document-content>`
	)
}

function dialog(controls: string): Uint8Array {
	return strToU8(
		`<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE dlg:window PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "dialog.dtd"><dlg:window xmlns:dlg="http://openoffice.org/2000/dialog" xmlns:script="http://openoffice.org/2000/script" dlg:id="Dialog1"><dlg:bulletinboard><dlg:button dlg:id="Button1">${controls}</dlg:button></dlg:bulletinboard></dlg:window>`
	)
}

function dialogEvent(name: string, macro: string, language: string): string {
	return `<script:event script:event-name="${name}" script:macro-name="${macro}" script:language="${language}"/>`
}

// `text` as UTF-16 with a byte-order mark.
function utf16(text: string, littleEndian: boolean): Uint8Array {
	const bytes = new Uint8Array(2 + 2 * text.length)
	const view = new DataView(bytes.buffer)

	view.setUint16(0, 0xfeff, littleEndian)

	for (let k = 0; k < text.length; k++) {
		view.setUint16(2 + 2 * k, text.charCodeAt(k), littleEndian)
	}

	return bytes
}

async function events(...parts: Uint8Array[]): Promise<readonly MacroEventBinding[]> {
	return readable(await readBasicProject(source(STANDARD), { eventParts: parts })).events
}

describe("LibreOffice Basic projects", () => {
	it("lists libraries and modules with kinds, sources and their library", async () => {
		const project = readable(await readBasicProject(source(STANDARD)))

		expect(project.language).toBe("basic")
		expect(project.container).toBe("odf")
		expect(project.refusedLibraries).toEqual([])
		expect(project.modules.map(entry => [entry.library, entry.name, entry.kind, entry.readOnly])).toEqual([
			["Standard", "Module1", "standard", false],
			["Standard", "Helpers", "class", false]
		])
		expect(project.modules[0]!.source).toBe('Sub Main\n  MsgBox "Hi"\nEnd Sub\n')
		expect(project.events).toEqual([])
	})

	it("refuses linked libraries without reading them", async () => {
		const reads: string[] = []
		const files: Record<string, Uint8Array> = {
			...STANDARD,
			"Basic/script-lc.xml": libraries(
				library("Standard"),
				'<library:library library:name="Tools" xlink:href="$(INST)/share/basic/Tools/script.xlb/" xlink:type="simple" library:link="true"/>',
				'<library:library library:name="Odd" library:link="yes"/>'
			)
		}
		const base = source(files)
		const project = readable(
			await readBasicProject({
				...base,
				read: path => {
					reads.push(path)

					return base.read(path)
				}
			})
		)

		expect(project.refusedLibraries).toEqual([
			{ name: "Tools", reason: "linked" },
			{ name: "Odd", reason: "linked" }
		])
		expect(reads.some(path => path.includes("Tools") || path.includes("Odd"))).toBe(false)
		expect(project.modules.map(entry => entry.name)).toEqual(["Module1", "Helpers"])
	})

	it("lists password-protected libraries as refused, with modules but no source", async () => {
		const project = readable(
			await readBasicProject(
				source({
					...STANDARD,
					"Basic/script-lc.xml": libraries(library("Standard"), library("Secret")),
					"Basic/Secret/script-lb.xml": index("Secret", ["Hidden"], 'library:readonly="false" library:passwordprotected="true"'),
					"Basic/Secret/Hidden.pba": new Uint8Array([1, 2, 3])
				})
			)
		)

		expect(project.refusedLibraries).toEqual([{ name: "Secret", reason: "passwordProtected" }])

		const hidden = project.modules.find(entry => entry.library === "Secret")

		expect(hidden).toMatchObject({ name: "Hidden", source: undefined })
	})

	it("refuses a module with an internal DTD subset (no entity expansion)", async () => {
		const bomb = module(
			"Module1",
			"&lol;",
			"normal",
			'<!DOCTYPE script:module [<!ENTITY lol "lololololol"><!ENTITY lol2 "&lol;&lol;&lol;">]>'
		)
		const project = await readBasicProject(source({ ...STANDARD, "Basic/Standard/Module1.xml": bomb }))

		expect(unreadableReason(project)).toMatch(/DTD/)
	})

	it("refuses an internal DTD subset in the library index too", async () => {
		const project = await readBasicProject(
			source({
				...STANDARD,
				"Basic/script-lc.xml": strToU8(
					`<!DOCTYPE library:libraries [<!ENTITY x "y">]><library:libraries ${LIBRARY_NS}>${library("Standard")}</library:libraries>`
				)
			})
		)

		expect(unreadableReason(project)).toMatch(/DTD/)
	})

	it("fails closed on missing, malformed, duplicate and unsafe entries", async () => {
		const cases: Record<string, Uint8Array>[] = [
			{ "Basic/Standard/Module1.xml": STANDARD["Basic/Standard/Module1.xml"]! },
			{ ...STANDARD, "Basic/Standard/Module1.xml": strToU8("<script:module") },
			{ ...STANDARD, "Basic/Standard/script-lb.xml": index("Standard", ["Module1", "MODULE1"]) },
			{ ...STANDARD, "Basic/script-lc.xml": libraries(library("Standard"), library("standard")) },
			{ ...STANDARD, "Basic/script-lc.xml": libraries(library("../Scripts")) },
			{ ...STANDARD, "Basic/script-lc.xml": libraries(library("A/B")) },
			{ ...STANDARD, "Basic/Standard/script-lb.xml": index("Standard", ["Missing"]) },
			{ ...STANDARD, "Basic/Standard/Module1.xml": module("Module1", "x", "macro") },
			{ ...STANDARD, "Basic/script-lc.xml": strToU8("<libraries/>") },
			{
				...STANDARD,
				"Basic/Standard/Module1.xml": strToU8(
					'<script:module xmlns:script="http://openoffice.org/2000/script" script:language="Python">import os</script:module>'
				)
			}
		]

		for (const files of cases) {
			const project = await readBasicProject(source(files))

			expect(project.readable).toBe(false)
		}
	})

	it("caps modules across libraries and the source of one module", async () => {
		const names = Array.from({ length: 600 }, (_, k) => `M${k}`)
		const files: Record<string, Uint8Array> = {
			"Basic/script-lc.xml": libraries(library("A"), library("B")),
			"Basic/A/script-lb.xml": index("A", names),
			"Basic/B/script-lb.xml": index("B", names)
		}

		for (const name of names) {
			files[`Basic/A/${name}.xml`] = module(name, "")
			files[`Basic/B/${name}.xml`] = module(name, "")
		}

		expect(unreadableReason(await readBasicProject(source(files)))).toMatch(/modules than the limit/)

		const big = module("Module1", "x".repeat(MACRO_PROJECT_LIMITS.sourcePerModule + 1))

		expect(unreadableReason(await readBasicProject(source({ ...STANDARD, "Basic/Standard/Module1.xml": big })))).toMatch(/limit/)
	})

	it("lists Scripts/ entries and reads a Scripts-only package", async () => {
		const project = readable(
			await readBasicProject(source({ "Scripts/python/evil.py": strToU8("import os"), "Scripts/beanshell/x.bsh": strToU8("x") }))
		)

		expect(project.modules).toEqual([])
		expect(project.scripts).toEqual(["Scripts/python/evil.py", "Scripts/beanshell/x.bsh"])
		expect(project.dialogs).toEqual([])
	})

	it("lists Dialogs/ entries and their control bindings, never as triggers", async () => {
		const files: Record<string, Uint8Array> = {
			...STANDARD,
			"Dialogs/dialog-lc.xml": strToU8(
				`<?xml version="1.0" encoding="UTF-8"?><library:libraries ${LIBRARY_NS}><library:library library:name="Standard" library:link="false"/></library:libraries>`
			),
			"Dialogs/Standard/dialog-lb.xml": strToU8(
				`<?xml version="1.0" encoding="UTF-8"?><library:library ${LIBRARY_NS} library:name="Standard"><library:element library:name="Dialog1"/></library:library>`
			),
			"Dialogs/Standard/Dialog1.xml": dialog(
				dialogEvent(
					"on-performaction",
					"vnd.sun.star.script:Standard.Module1.Main?language=Basic&amp;location=document",
					"Script"
				) +
					dialogEvent("on-mouseover", "Standard.Module1.Main", "StarBasic") +
					'<script:event script:listener-type="XActionListener" script:listener-method="actionPerformed" script:macro-name="document:Standard.Module1.Main" script:language="StarBasic"/>'
			),
			"Dialogs/Standard/Plain.xml": dialog("")
		}
		const project = readable(await readBasicProject(source(files)))

		expect(project.dialogs).toEqual(Object.keys(files).filter(path => path.startsWith("Dialogs/")))
		expect(project.events).toEqual([
			{ event: "on-performaction", library: "Standard", module: "Module1", procedure: "Main", location: "document", trigger: false },
			{ event: "on-mouseover", library: "Standard", module: "Module1", procedure: "Main", location: "", trigger: false },
			{
				event: "XActionListener.actionPerformed",
				library: "Standard",
				module: "Module1",
				procedure: "Main",
				location: "document",
				trigger: false
			}
		])

		// A Dialogs-only package is listed too.
		expect(readable(await readBasicProject(source({ "Dialogs/Standard/Dialog1.xml": dialog("") }))).dialogs).toEqual([
			"Dialogs/Standard/Dialog1.xml"
		])
	})

	it("fails closed on a malformed or DTD-carrying dialog and caps the dialogs parsed", async () => {
		for (const bytes of [
			strToU8('<dlg:window xmlns:dlg="http://openoffice.org/2000/dialog"><script:event'),
			strToU8('<!DOCTYPE x [<!ENTITY a "b">]><dlg:window xmlns:dlg="http://openoffice.org/2000/dialog"/>'),
			strToU8('<other xmlns:script="http://openoffice.org/2000/script"><script:event/></other>')
		]) {
			const project = await readBasicProject(source({ ...STANDARD, "Dialogs/Standard/Dialog1.xml": bytes }))

			expect(project.readable).toBe(false)
			expect(project.dialogs).toEqual(["Dialogs/Standard/Dialog1.xml"])
		}

		const many = Object.fromEntries(
			Array.from({ length: MACRO_PROJECT_LIMITS.modules + 1 }, (_, k) => [`Dialogs/Standard/D${k}.xml`, dialog("")])
		)

		expect(unreadableReason(await readBasicProject(source(many)))).toMatch(/dialogs than the limit/)
	})
})

describe("ODF event bindings", () => {
	it("marks only dom:click on a shape and form:performaction on a button as triggers", async () => {
		const list = await events(
			content(
				onShape(listener("dom:click"), listener("dom:mouseover")) +
					onButton(listener("form:performaction"), listener("form:on-focus"), listener("dom:click")),
				listener("dom:load") + listener("office:new")
			)
		)
		const summary = list.map(binding => [binding.event, binding.trigger])

		expect(summary).toEqual([
			["dom:load", false],
			["office:new", false],
			["dom:click", true],
			["dom:mouseover", false],
			["form:performaction", true],
			["form:on-focus", false],
			["dom:click", false]
		])
		expect(list[2]).toEqual({
			event: "dom:click",
			library: "Standard",
			module: "Module1",
			procedure: "Main",
			location: "document",
			trigger: true
		})
	})

	it("refuses application and share locations, other languages and targets not in the document", async () => {
		const list = await events(
			content(
				onShape(
					listener("dom:click", "Standard.Module1.Main", "language=Basic&amp;location=application"),
					listener("dom:click", "Tools.Module1.Main", "language=Basic&amp;location=share"),
					listener("dom:click", "Standard.Module1.Main", "language=Python&amp;location=document"),
					listener("dom:click", "Standard.Missing.Main"),
					listener("dom:click", "Other.Module1.Main"),
					listener("dom:click", "Standard.Module1.Main", "language=Basic&amp;location=document&amp;location=application"),
					listener("dom:click", "Standard.Main"),
					listener("dom:click", "standard.MODULE1.Main")
				)
			)
		)

		expect(list.map(binding => binding.trigger)).toEqual([false, false, false, false, false, false, false, true])
		expect(list.map(binding => binding.location)).toEqual([
			"application",
			"share",
			"document",
			"document",
			"document",
			"",
			"",
			"document"
		])
	})

	it("never binds to a linked or password-protected library", async () => {
		const files: Record<string, Uint8Array> = {
			...STANDARD,
			"Basic/script-lc.xml": libraries(
				library("Standard"),
				library("Secret"),
				'<library:library library:name="Linked" library:link="true"/>'
			),
			"Basic/Secret/script-lb.xml": index("Secret", ["Module1"], 'library:passwordprotected="true"')
		}
		const project = readable(
			await readBasicProject(source(files), {
				eventParts: [content(onShape(listener("dom:click", "Secret.Module1.Main"), listener("dom:click", "Linked.Module1.Main")))]
			})
		)

		expect(project.events.map(binding => binding.trigger)).toEqual([false, false])
	})

	it("resolves event-name prefixes by namespace, not by spelling", async () => {
		const rebound = strToU8(
			`<office:document-content ${OFFICE_NS} xmlns:ev="http://www.w3.org/2001/xml-events" xmlns:fake="urn:fake"><office:body>` +
				onShape(listener("ev:click"), listener("fake:click")) +
				`<draw:rect xmlns:dom="urn:other"><office:event-listeners>${listener("dom:click")}</office:event-listeners></draw:rect>` +
				"</office:body></office:document-content>"
		)
		const list = await events(rebound)

		expect(list.map(binding => [binding.event, binding.trigger])).toEqual([
			["dom:click", true],
			["fake:click", false],
			["dom:click", false]
		])
	})

	it("reads the older script:macro-name form only with a Basic language and a document location", async () => {
		const macro = (language: string, name: string): string =>
			`<script:event-listener script:language="${language}" script:event-name="dom:click" script:macro-name="${name}"/>`
		const list = await events(
			content(
				onShape(
					macro("ooo:Basic", "document:Standard.Module1.Main"),
					macro("StarBasic", "Standard.Module1.Main"),
					macro("ooo:Python", "document:Standard.Module1.Main"),
					macro("ooo:Basic", "application:Standard.Module1.Main")
				)
			)
		)

		expect(list.map(binding => [binding.location, binding.trigger])).toEqual([
			["document", true],
			["", false],
			["document", false],
			["application", false]
		])
	})

	it("skips parts without listeners, caps the listing and refuses an internal DTD in an event part", async () => {
		expect(await events(content("<office:text/>"))).toEqual([])

		const many = content(onShape(...Array.from({ length: BASIC_EVENT_LIMIT + 5 }, () => listener("dom:click"))))

		expect(await events(many, many)).toHaveLength(BASIC_EVENT_LIMIT)

		const dtd = strToU8(
			`<!DOCTYPE x [<!ENTITY a "b">]><office:document-content ${OFFICE_NS}>${onShape(listener("dom:click"))}</office:document-content>`
		)

		expect((await readBasicProject(source(STANDARD), { eventParts: [dtd] })).readable).toBe(false)
	})

	it("reads UTF-16 event parts, which the listener pre-check never skips", async () => {
		const text = `<?xml version="1.0" encoding="UTF-16"?><office:document-content ${OFFICE_NS}>${onShape(listener("dom:click"))}</office:document-content>`

		for (const littleEndian of [true, false]) {
			expect((await events(utf16(text, littleEndian))).map(binding => [binding.event, binding.trigger])).toEqual([
				["dom:click", true]
			])
		}
	})

	it("parses script URLs strictly", () => {
		expect(parseScriptUrl("vnd.sun.star.script:Standard.Module1.Main?language=Basic&location=document")).toEqual({
			library: "Standard",
			module: "Module1",
			procedure: "Main",
			language: "Basic",
			location: "document"
		})
		expect(parseScriptUrl("VND.SUN.STAR.SCRIPT:A.B.C")).toMatchObject({ language: undefined, location: undefined })
		expect(parseScriptUrl("https://example.com/A.B.C")).toBeUndefined()
		expect(parseScriptUrl("vnd.sun.star.script:A.B")).toBeUndefined()
		expect(parseScriptUrl("vnd.sun.star.script:A..C")).toBeUndefined()
		expect(parseScriptUrl("vnd.sun.star.script:A.B.C?location=%E0")).toBeUndefined()
		expect(parseScriptUrl(`vnd.sun.star.script:A.B.C?x=${"y".repeat(5000)}`)).toBeUndefined()
	})
})

// --- Corpus ---

const CORPUS_BASIC = [
	"ods/tika__testODSMacro.ods",
	"odp/tika__testODPMacro.odp",
	"odt/lo__tdf100492.odt",
	"ods/lo__vba-document-module.ods",
	"odt/lo__tdf151846.odt",
	"odt/odftk__nestedFrames.odt"
].filter(path => existsSync(join(CORPUS_DIR, path)))

describe("Basic trigger targets", () => {
	it("reads only a Basic procedure of the document from a script URL or a document: macro name", () => {
		expect(basicTriggerTarget("vnd.sun.star.script:Standard.Module1.Main?language=Basic&location=document")).toEqual({
			library: "Standard",
			module: "Module1",
			procedure: "Main"
		})
		expect(basicTriggerTarget("document:Lib.Mod.Run")).toEqual({ library: "Lib", module: "Mod", procedure: "Run" })

		for (const target of [
			"vnd.sun.star.script:Standard.Module1.Main?language=Basic&location=application",
			"vnd.sun.star.script:Tools.Module1.Main?language=Basic&location=share",
			"vnd.sun.star.script:Standard.Module1.Main?language=Python&location=document",
			"vnd.sun.star.script:Standard.Module1.Main?location=document",
			"vnd.sun.star.script:Standard.Main?language=Basic&location=document",
			"application:Standard.Module1.Main",
			"Standard.Module1.Main",
			"ppaction://macro?name=Main",
			""
		]) {
			expect(basicTriggerTarget(target), target).toBeUndefined()
		}
	})

	it("lets a target run only when the inspection listed it as a trigger, names compared without case", async () => {
		const list = await events(content(onShape(listener("dom:click"), listener("dom:mouseover", "Standard.Module1.Hover"))))

		expect(basicTriggerListed(list, { library: "standard", module: "MODULE1", procedure: "main" })).toBe(true)
		// Bound to a hover only: listed, never a trigger.
		expect(basicTriggerListed(list, { library: "Standard", module: "Module1", procedure: "Hover" })).toBe(false)
		expect(basicTriggerListed(list, { library: "Other", module: "Module1", procedure: "Main" })).toBe(false)
	})
})

describe.skipIf(CORPUS_BASIC.length === 0)("corpus ODF files with Basic", () => {
	it("read, with their click and button bindings as triggers", async () => {
		for (const path of CORPUS_BASIC) {
			const bytes = new Uint8Array(readFileSync(join(CORPUS_DIR, path)))
			const location = await locateMacroProject(bytesSource(bytes))

			if (location.kind !== "located") {
				throw new Error(`${path}: ${location.kind}`)
			}

			const files = unzipSync(bytes, { filter: file => file.name === "content.xml" || file.name === "styles.xml" })
			const project = readable(await readBasicProject(location.source, { eventParts: Object.values(files) }))

			expect(project.modules.length, path).toBeGreaterThan(0)
			expect(project.modules.every(entry => entry.source !== undefined)).toBe(true)

			if (path === "odt/odftk__nestedFrames.odt") {
				expect(project.dialogs).toContain("Dialogs/Standard/Dialog1.xml")
				expect(project.events.filter(binding => binding.event === "on-performaction")).toHaveLength(2)
			}

			for (const binding of project.events) {
				expect(binding.trigger, `${path} ${binding.event}`).toBe(
					binding.event === "dom:click" || binding.event === "form:performaction"
				)
			}
		}
	})
})
