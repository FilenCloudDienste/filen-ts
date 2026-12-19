import { describe, expect, it } from "vitest"
import { basicTriggerListed, basicTriggerTarget } from "../../core/macros/basic/odf"
import type { MacroEventBinding } from "../../core/macros/types"
import { bytesSource } from "../../core/opc"
import { openOdp } from "../../core/odp/read/document"
import { openOdsSession } from "../../core/ods/session"
import { macroActionTrigger } from "../../core/presentation/actions"
import type { SheetDrawings } from "../../core/xlsx/drawings/feature"
import { inspectMacros } from "../../dom/macros/inspect"
import { IMMEDIATE } from "../sheetSessionFixtures"
import { basicListeners, macroOdp, macroOds, macroOdt, type OdfMacroLibrary } from "./fixtures/odf"
import { macroCryptoDeps } from "./fixtures/signature"

// LibreOffice Basic in each ODF host: what a spreadsheet, a presentation and a text document give the view as
// triggers (a shape's click, a push button's action), and that only those the inspection lists as triggers may run.
// Hover and focus bindings, a linked library and the user's own libraries never become one.

const LIBRARIES: readonly OdfMacroLibrary[] = [
	{
		name: "Standard",
		modules: [{ name: "Module1", source: 'Sub Main\n  MsgBox "Hi"\nEnd Sub\nSub Hover\nEnd Sub\nSub Focus\nEnd Sub\n' }]
	},
	{ name: "Linked", linked: true }
]

async function events(bytes: Uint8Array): Promise<readonly MacroEventBinding[]> {
	const inspection = await inspectMacros(bytes, { deps: macroCryptoDeps })

	if (inspection.kind !== "project" || !inspection.project.readable) throw new Error(`no readable project: ${inspection.kind}`)

	expect(inspection.project.refusedLibraries).toEqual([{ name: "Linked", reason: "linked" }])

	return inspection.project.events
}

function runs(list: readonly MacroEventBinding[], target: string | undefined): boolean {
	const parsed = target === undefined ? undefined : basicTriggerTarget(target)

	return parsed !== undefined && basicTriggerListed(list, parsed)
}

const RECT = 'svg:width="3cm" svg:height="1cm" svg:x="1cm"'

describe("LibreOffice Basic triggers per host", () => {
	it("spreadsheet: a push button's action and a shape's click run; hover, focus and a linked library's never", async () => {
		const bytes = macroOds({
			libraries: LIBRARIES,
			forms:
				'<form:form form:name="Standard">' +
				`<form:button form:name="Run" xml:id="c1" form:id="c1" form:label="Run">${basicListeners("form:performaction")}</form:button>` +
				`<form:button form:name="Focus" xml:id="c2" form:id="c2" form:label="Focus">${basicListeners("form:on-focus", "Standard.Module1.Focus")}</form:button>` +
				"</form:form>",
			shapes:
				`<draw:control draw:name="Run button" draw:control="c1" ${RECT} svg:y="1cm"/>` +
				`<draw:control draw:name="Focus button" draw:control="c2" ${RECT} svg:y="3cm"/>` +
				`<draw:custom-shape draw:name="Clicked" ${RECT} svg:y="5cm">${basicListeners("dom:click")}<text:p>Click</text:p><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape>` +
				`<draw:custom-shape draw:name="Hovered" ${RECT} svg:y="7cm">${basicListeners("dom:mouseover", "Standard.Module1.Hover")}<text:p>Hover</text:p><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape>` +
				`<draw:custom-shape draw:name="Linked" ${RECT} svg:y="9cm">${basicListeners("dom:click", "Linked.Module1.Main")}<text:p>Linked</text:p><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape>`
		})
		const list = await events(bytes)
		const opened = await openOdsSession(bytesSource(bytes), { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const sheet = opened.info.sheets[0]?.id ?? 0

		await opened.session.intent()

		const drawings = (await opened.session.layout(sheet)).extensions?.drawings as SheetDrawings | undefined
		const objects = drawings?.objects ?? []

		expect(objects.map(object => [object.name, runs(list, object.macro)])).toEqual([
			["Run button", true],
			["Clicked", true],
			["Hovered", false],
			["Linked", false]
		])
		opened.session.close()
	})

	it("presentation: a shape's click runs; a hover binding never becomes an action", async () => {
		const bytes = macroOdp({
			libraries: LIBRARIES,
			shapes:
				`<draw:rect draw:name="Clicked" ${RECT} svg:y="1cm">${basicListeners("dom:click")}</draw:rect>` +
				`<draw:rect draw:name="Hovered" ${RECT} svg:y="3cm">${basicListeners("dom:mouseover", "Standard.Module1.Hover")}</draw:rect>` +
				`<draw:rect draw:name="Linked" ${RECT} svg:y="5cm">${basicListeners("dom:click", "Linked.Module1.Main")}</draw:rect>`
		})
		const list = await events(bytes)
		const opened = await openOdp(bytesSource(bytes))

		if (opened.kind !== "opened") throw new Error(opened.reason)

		const ref = opened.deck.slides[0]

		if (ref === undefined) throw new Error("no slide")

		const shapes = (await opened.parts.slide(ref)).shapes
		const triggers = shapes.map(shape => {
			const trigger = macroActionTrigger(shape.actions?.click, "click")

			return [
				shape.name,
				trigger?.kind === "trigger" &&
					trigger.library !== undefined &&
					trigger.module !== undefined &&
					basicTriggerListed(list, { library: trigger.library, module: trigger.module, procedure: trigger.procedure })
			]
		})

		expect(triggers).toEqual([
			["Clicked", true],
			["Hovered", false],
			["Linked", false]
		])
		expect(macroActionTrigger(shapes[0]?.actions?.click, "hover")).toEqual({ kind: "refused", reason: "hover" })
	})

	it("lists a binding by its own library when two libraries have the same module and procedure names", async () => {
		const libraries: readonly OdfMacroLibrary[] = [
			{ name: "Standard", modules: [{ name: "Module1", source: "Sub Main\nEnd Sub\n" }] },
			{ name: "Lib2", modules: [{ name: "Module1", source: "Sub Main\nEnd Sub\nSub Only2\nEnd Sub\n" }] }
		]
		const bytes = macroOdp({
			libraries,
			shapes:
				`<draw:rect draw:name="Standard" ${RECT} svg:y="1cm">${basicListeners("dom:click")}</draw:rect>` +
				`<draw:rect draw:name="Lib2" ${RECT} svg:y="3cm">${basicListeners("dom:click", "Lib2.Module1.Main")}</draw:rect>`
		})
		const inspection = await inspectMacros(bytes, { deps: macroCryptoDeps })

		if (inspection.kind !== "project" || !inspection.project.readable) throw new Error(inspection.kind)

		const list = inspection.project.events

		expect(inspection.project.modules.map(module => [module.library, module.name])).toEqual([
			["Standard", "Module1"],
			["Lib2", "Module1"]
		])
		expect(basicTriggerListed(list, { library: "Standard", module: "Module1", procedure: "Main" })).toBe(true)
		expect(basicTriggerListed(list, { library: "Lib2", module: "Module1", procedure: "Main" })).toBe(true)
		// Listed by library and module only; the run resolves the procedure within that library (its own test).
		expect(basicTriggerListed(list, { library: "Standard", module: "Module1", procedure: "Only2" })).toBe(false)
	})

	it("resolves the event name's prefix as the inspection does: another namespace's click is no trigger", async () => {
		const listener = (declaration: string, event: string): string =>
			`<office:event-listeners><script:event-listener ${declaration} script:language="ooo:script" script:event-name="${event}" xlink:href="vnd.sun.star.script:Standard.Module1.Main?language=Basic&amp;location=document" xlink:type="simple"/></office:event-listeners>`
		const OTHER = 'xmlns:dom="urn:example:other"'
		const EVENTS = 'xmlns:ev="http://www.w3.org/2001/xml-events"'
		const odp = macroOdp({
			libraries: LIBRARIES,
			shapes:
				`<draw:rect draw:name="Other" ${RECT} svg:y="1cm">${listener(OTHER, "dom:click")}</draw:rect>` +
				`<draw:rect draw:name="Events" ${RECT} svg:y="3cm">${listener(EVENTS, "ev:click")}</draw:rect>`
		})
		const opened = await openOdp(bytesSource(odp))

		if (opened.kind !== "opened") throw new Error(opened.reason)

		const ref = opened.deck.slides[0]

		if (ref === undefined) throw new Error("no slide")

		const shapes = (await opened.parts.slide(ref)).shapes

		expect(shapes.map(shape => [shape.name, macroActionTrigger(shape.actions?.click, "click")?.kind])).toEqual([
			["Other", "refused"],
			["Events", "trigger"]
		])

		const ods = macroOds({
			libraries: LIBRARIES,
			shapes:
				`<draw:custom-shape draw:name="Other" ${RECT} svg:y="1cm">${listener(OTHER, "dom:click")}<text:p>Other</text:p><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape>` +
				`<draw:custom-shape draw:name="Events" ${RECT} svg:y="3cm">${listener(EVENTS, "ev:click")}<text:p>Events</text:p><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape>`
		})
		const list = await events(ods)
		const session = await openOdsSession(bytesSource(ods), { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (session.kind !== "opened") throw new Error(session.kind)

		await session.session.intent()

		const sheet = session.info.sheets[0]?.id ?? 0
		const objects = ((await session.session.layout(sheet)).extensions?.drawings as SheetDrawings | undefined)?.objects ?? []

		expect(objects.map(object => [object.name, object.macro !== undefined, runs(list, object.macro)])).toEqual([
			["Other", false, false],
			["Events", true, true]
		])
		session.session.close()
	})

	it("text document: the project is read from the file with its modules, for the Run list", async () => {
		const inspection = await inspectMacros(macroOdt({ libraries: LIBRARIES, paragraphs: ["Hello"] }), { deps: macroCryptoDeps })

		expect(inspection.kind).toBe("project")

		if (inspection.kind === "project" && inspection.project.readable) {
			expect(inspection.project.language).toBe("basic")
			expect(inspection.project.modules.map(module => [module.library, module.name])).toEqual([["Standard", "Module1"]])
			expect(inspection.signature.state).toBe("unsigned")
		}
	})
})
