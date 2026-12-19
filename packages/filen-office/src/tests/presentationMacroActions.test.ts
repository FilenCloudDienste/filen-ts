import { describe, expect, it } from "vitest"
import { Lexer } from "../core/macros/lang/lexer"
import { classifyAction, macroActionTrigger, type ActionContext } from "../core/presentation/actions"
import type { Action } from "../core/presentation/model"

// A macro action is refused and inert in the model; where macros are enabled, a click action names the procedure it
// may start, and a hover action never starts anything.

const context: ActionContext = { slideOf: () => undefined }

function macro(verb: string): Action | undefined {
	return classifyAction({ action: verb }, context)
}

describe("macro action triggers", () => {
	it("stays refused in the model", () => {
		expect(macro("ppaction://macro?name=Macro1")).toEqual({ kind: "refused", what: "macro", raw: "ppaction://macro?name=Macro1" })
	})

	it.each([
		["ppaction://macro?name=Macro1", { kind: "trigger", procedure: "Macro1" }],
		["ppaction://macro?name=Module1.Macro1", { kind: "trigger", module: "Module1", procedure: "Macro1" }],
		["PPACTION://MACRO?NAME=Résumé_2", { kind: "trigger", procedure: "Résumé_2" }],
		// Combining marks: decomposed Latin, Thai and Devanagari names.
		["ppaction://macro?name=Re\u0301sume\u0301", { kind: "trigger", procedure: "Re\u0301sume\u0301" }],
		["ppaction://macro?name=Module1.สวัสดี", { kind: "trigger", module: "Module1", procedure: "สวัสดี" }],
		["ppaction://macro?name=नमस्ते", { kind: "trigger", procedure: "नमस्ते" }],
		[`ppaction://macro?name=${"M".repeat(255)}`, { kind: "trigger", procedure: "M".repeat(255) }],
		[" ppaction://macro?name= Run ", { kind: "trigger", procedure: "Run" }]
	] as const)("a click on %s triggers its procedure", (verb, expected) => {
		expect(macroActionTrigger(macro(verb), "click")).toEqual(expected)
	})

	it("triggers only names the macro lexer reads as one identifier", () => {
		for (const name of ["Résumé_2", "Re\u0301sume\u0301", "สวัสดี", "नमस्ते", "M".repeat(255)]) {
			const lexer = new Lexer(name)

			expect(lexer.next()).toMatchObject({ kind: "word", text: name })
			expect(lexer.next().kind).not.toBe("word")
		}
	})

	it("refuses every macro hover action", () => {
		expect(macroActionTrigger(macro("ppaction://macro?name=Macro1"), "hover")).toEqual({ kind: "refused", reason: "hover" })
		expect(macroActionTrigger(macro("ppaction://macro"), "hover")).toEqual({ kind: "refused", reason: "hover" })
	})

	it.each([
		"ppaction://macro",
		"ppaction://macro?name=",
		"ppaction://macro?name=Other.pptm!Module1.Macro1",
		"ppaction://macro?name=Project.Module1.Macro1",
		"ppaction://macro?name=1Macro",
		"ppaction://macro?name=Module1.",
		"ppaction://macro?name=.Macro1",
		"ppaction://macro?name=Macro%31",
		"ppaction://macro?name=Macro 1",
		`ppaction://macro?name=${"M".repeat(256)}`,
		// Outside the Basic Multilingual Plane, which the macro lexer never reads as a name.
		"ppaction://macro?name=\u{1D400}Macro",
		"ppaction://macro?name=Macro\u{1D400}",
		"ppaction://macro?name=\u0301Macro"
	])("a click on %s names nothing in this file", verb => {
		expect(macroActionTrigger(macro(verb), "click")).toEqual({ kind: "refused", reason: "notInFile" })
	})

	it("triggers a LibreOffice Basic procedure of the document an OpenDocument click names, with its library", () => {
		const script = (raw: string): Action => ({ kind: "refused", what: "script", raw })

		expect(macroActionTrigger(script("vnd.sun.star.script:Standard.Module1.Main?language=Basic&location=document"), "click")).toEqual({
			kind: "trigger",
			library: "Standard",
			module: "Module1",
			procedure: "Main"
		})
		expect(macroActionTrigger(script("document:Lib.Mod.Run"), "click")).toEqual({
			kind: "trigger",
			library: "Lib",
			module: "Mod",
			procedure: "Run"
		})

		for (const raw of [
			"vnd.sun.star.script:Standard.Module1.Main?language=Basic&location=application",
			"vnd.sun.star.script:Standard.Module1.Main?language=Python&location=document",
			"Standard.Module1.Main",
			"script"
		]) {
			expect(macroActionTrigger(script(raw), "click"), raw).toEqual({ kind: "refused", reason: "notInFile" })
		}

		expect(macroActionTrigger(script("vnd.sun.star.script:Standard.Module1.Main?language=Basic&location=document"), "hover")).toEqual({
			kind: "refused",
			reason: "hover"
		})
	})

	it("is not a trigger for any other action", () => {
		const others: (Action | undefined)[] = [
			undefined,
			macro("ppaction://program"),
			macro("ppaction://ole?verb=0"),
			macro("ppaction://hlinkshowjump?jump=nextslide"),
			macro("javascript:alert(1)"),
			{ kind: "url", href: "https://example.com" }
		]

		for (const action of others) {
			expect(macroActionTrigger(action, "click")).toBeUndefined()
			expect(macroActionTrigger(action, "hover")).toBeUndefined()
		}
	})
})
