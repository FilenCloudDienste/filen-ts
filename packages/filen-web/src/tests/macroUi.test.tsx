// @vitest-environment jsdom

import { useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { MacroInspection } from "@filen/office/dom/macros/inspect"
import type { MacroFinding } from "@filen/office/core/macros/lang/bytecode"
import type { MacroModule, MacroProjectReadable, MacroSignatureState } from "@filen/office/core/macros/types"
import { MACRO_DISPLAY_CAPS } from "@filen/office/core/macros/limits"
import { MacroBanner } from "@/features/office/macros/macroBanner"
import { MACRO_VIEW_LIST_CAP, MacroCodeViewer } from "@/features/office/macros/macroCodeViewer"
import { MacroConsentDialog } from "@/features/office/macros/macroConsentDialog"
import { RunMacroDialog } from "@/features/office/macros/runMacroDialog"
import { TriggerConfirmDialog } from "@/features/office/macros/triggerConfirmDialog"
import { MacroRunOverlay, type MacroRunOverlayProps } from "@/features/office/macros/macroRunOverlay"
import { MACRO_OUTPUT_VISIBLE_LINES, MacroOutputPanel, MacroRunPrompt } from "@/features/office/macros/macroRunPrompt"
import {
	MACRO_DIALOG_CAPTION,
	isMacroEventProcedure,
	macroBannerModel,
	macroEventKeys,
	macroOutputTail,
	macroRefusalSummary
} from "@/features/office/macros/macroUi.logic"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { i18n } from "@/lib/i18n"
import { useToastClearance } from "@/lib/toastClearance"

// The macro UI: attacker strings render as text, sanitized, inside
// <bdi>; the banner never names a certificate; stomping and the signature state show together; locked (DPB) source
// is shown; event procedures and triggers ask first; StatusBar text is labelled as the macro's.

// The real English catalog: the macro UI reads every fixed string from it.
const t = i18n.getFixedT("en", "preview")

// Right-to-left override and isolate, a C0 control and an HTML-looking payload.
const RLO = "‮"
const LRI = "⁦"
const HOSTILE = `${RLO}evil${LRI}<img src=x onerror=alert(1)>\u0007`
const CLEAN = "evil<img src=x onerror=alert(1)>"
const CN = "Microsoft Corporation"

function hasBidiOrControl(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i)
		const bidi =
			(code >= 0x202a && code <= 0x202e) ||
			(code >= 0x2066 && code <= 0x2069) ||
			code === 0x200e ||
			code === 0x200f ||
			code === 0x061c
		const control = (code < 0x20 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f)

		if (bidi || control) {
			return true
		}
	}

	return false
}

// Every <bdi> under `root` whose text contains `needle`; asserts each one is clean.
function bdisWith(root: ParentNode, needle: string): HTMLElement[] {
	const found = Array.from(root.querySelectorAll("bdi")).filter(node => node.textContent.includes(needle))

	for (const node of found) {
		expect(hasBidiOrControl(node.textContent)).toBe(false)
	}

	return found
}

function module(overrides: Partial<MacroModule> = {}): MacroModule {
	return {
		name: "Module1",
		kind: "standard",
		library: undefined,
		source: 'Sub Hello()\n    MsgBox "hi"\nEnd Sub\n',
		attributes: [],
		hidden: false,
		readOnly: false,
		stomped: false,
		...overrides
	}
}

function project(overrides: Partial<MacroProjectReadable> = {}): MacroProjectReadable {
	return {
		readable: true,
		container: "ooxml",
		language: "vba",
		xlm: undefined,
		scripts: [],
		dialogs: [],
		name: "VBAProject",
		codepage: 1252,
		lockedForViewing: false,
		modules: [module()],
		refusedLibraries: [],
		projectReferences: [],
		events: [],
		...overrides
	}
}

function inspection(
	options: { project?: MacroProjectReadable; state?: MacroSignatureState; stomped?: boolean; subject?: string } = {}
): MacroInspection {
	const state = options.state ?? "unsigned"

	return {
		kind: "project",
		project: options.project ?? project(),
		projectDigest: "a".repeat(64),
		signature: {
			state,
			signatures:
				state === "unsigned"
					? []
					: [
							{
								format: "v3",
								state,
								subjectName: options.subject ?? CN,
								issuerName: options.subject ?? CN,
								notBefore: 0,
								notAfter: 4_000_000_000_000,
								digestAlgorithm: "SHA-256",
								signatureAlgorithm: "RSA 2048"
							}
						]
		},
		stomped: options.stomped ?? false,
		xlm: { kind: "none" }
	}
}

const noop = (): void => undefined

describe("macro banner", () => {
	it("never shows the certificate name, and shows stomping together with the signature", () => {
		const { container } = render(
			<MacroBanner
				inspection={inspection({ state: "valid", stomped: true, subject: `${CN} ${HOSTILE}` })}
				consent="off"
				onViewCode={noop}
				onEnable={noop}
				onRunMacro={noop}
				onDisable={noop}
			/>
		)
		const banner = screen.getByRole("region", { name: "Macros" })

		expect(banner.textContent).not.toContain(CN)
		expect(banner.textContent).not.toContain("evil")
		expect(banner.textContent).toContain("This file contains macros (VBA, signed). Disabled.")
		expect(banner.textContent).toContain("The code shown may not be what Microsoft Office would run.")
		expect(container.querySelector("[data-slot=macro-banner-message]")?.textContent).toContain("VBA, signed")
		expect(screen.getByRole("button", { name: "View code" })).toBeTruthy()
		expect(screen.getByRole("button", { name: "Enable…" })).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Run macro…" })).toBeNull()
	})

	it("shows Enable pending and ignores clicks while the project is read again", () => {
		const onEnable = vi.fn()

		render(
			<MacroBanner
				inspection={inspection()}
				consent="off"
				onViewCode={noop}
				onEnable={onEnable}
				onRunMacro={noop}
				onDisable={noop}
				enablePending
			/>
		)

		const enable = screen.getByRole("button", { name: "Enable…" })

		enable.focus()
		fireEvent.click(enable)
		expect(onEnable).not.toHaveBeenCalled()
		expect(enable.getAttribute("aria-busy")).toBe("true")
		expect(enable.getAttribute("aria-disabled")).toBe("true")
		expect(document.activeElement).toBe(enable)
	})

	it("offers run, view and disable once enabled, and calls back", () => {
		const onRunMacro = vi.fn()
		const onDisable = vi.fn()

		render(
			<MacroBanner
				inspection={inspection({ state: "weak" })}
				consent="remembered"
				onViewCode={noop}
				onEnable={noop}
				onRunMacro={onRunMacro}
				onDisable={onDisable}
			/>
		)

		expect(screen.getByRole("region", { name: "Macros" }).textContent).toContain("Macros enabled for this file (VBA, signed (weak)).")
		fireEvent.click(screen.getByRole("button", { name: "Run macro…" }))
		fireEvent.click(screen.getByRole("button", { name: "Disable" }))
		expect(onRunMacro).toHaveBeenCalledOnce()
		expect(onDisable).toHaveBeenCalledOnce()
		expect(screen.queryByRole("button", { name: "Enable…" })).toBeNull()
	})

	it("covers every state", () => {
		expect(macroBannerModel(t, { kind: "none", xlm: { kind: "none" } }, "off")).toBeNull()
		expect(macroBannerModel(t, inspection(), "session")?.state).toBe("enabledSession")
		expect(macroBannerModel(t, { kind: "unreadable", container: "ooxml", reason: "x", xlm: { kind: "none" } }, "off")).toMatchObject({
			state: "unreadable",
			viewable: false
		})
		expect(
			macroBannerModel(
				t,
				{
					kind: "project",
					projectDigest: "a".repeat(64),
					signature: { state: "unsigned", signatures: [] },
					stomped: false,
					xlm: { kind: "none" },
					project: {
						readable: false,
						reason: "unknown dir record",
						container: "ooxml",
						language: "vba",
						xlm: undefined,
						scripts: [],
						dialogs: []
					}
				},
				"remembered"
			)
		).toMatchObject({ state: "unreadable", message: "This file contains macros (unreadable)." })
		expect(
			macroBannerModel(t, { kind: "none", xlm: { kind: "found", xlm: { sheets: [], autoNames: ["Auto_Open"] } } }, "off")?.state
		).toBe("xlmOnly")
		expect(
			macroBannerModel(
				t,
				inspection({ project: project({ language: "basic", container: "odf", modules: [], scripts: ["Scripts/python/a.py"] }) }),
				"off"
			)?.state
		).toBe("scriptsOnly")
		// A broken signature still says "contains macros" and warns.
		expect(macroBannerModel(t, inspection({ state: "invalid" }), "off")).toMatchObject({ state: "disabled", warning: true })
	})
})

describe("macro code viewer", () => {
	it("renders hostile names and the certificate name as sanitized text in <bdi>, labelled unverified", () => {
		const longName = `${HOSTILE}${"m".repeat(500)}`

		render(
			<MacroCodeViewer
				open
				onOpenChange={noop}
				fileName={`${HOSTILE}.xlsm`}
				inspection={inspection({
					state: "valid",
					stomped: true,
					subject: HOSTILE,
					project: project({ modules: [module({ name: longName, stomped: true }), module({ name: "Sheet1", kind: "document" })] })
				})}
			/>
		)

		const dialog = screen.getByRole("dialog")

		// No element was created from the payload.
		expect(dialog.querySelector("img")).toBeNull()

		const moduleBdis = bdisWith(dialog, "evil<img")

		expect(moduleBdis.length).toBeGreaterThanOrEqual(3)

		const moduleName = within(dialog)
			.getAllByRole("button")
			.find(button => button.getAttribute("data-slot") === "macro-module")
			?.querySelector("bdi")

		expect(moduleName?.textContent.startsWith(CLEAN)).toBe(true)
		expect(moduleName?.textContent.length).toBe(MACRO_DISPLAY_CAPS.name)
		expect(moduleName?.textContent.endsWith("…")).toBe(true)

		const subject = dialog.querySelector("[data-slot=macro-signature-subject]")

		expect(subject?.textContent).toBe(`Name in certificate (unverified): ${CLEAN}`)
		expect(subject?.querySelector("bdi")?.textContent).toBe(CLEAN)

		// Stomping and the signature state, together in the panel.
		const panel = dialog.querySelector("[data-slot=macro-signature-panel]")

		expect(panel?.textContent).toContain("Signature: signed.")
		expect(panel?.textContent).toContain("The code shown may not be what Microsoft Office would run.")
	})

	it("shows the source of a project locked for viewing (DPB)", () => {
		const source = 'Sub Secret()\n    Range("A1").Value = 42\nEnd Sub\n'

		render(
			<MacroCodeViewer
				open
				onOpenChange={noop}
				fileName="book.xlsm"
				inspection={inspection({
					project: project({ lockedForViewing: true, modules: [module({ name: "Hidden", source, hidden: true })] })
				})}
			/>
		)

		const dialog = screen.getByRole("dialog")

		expect(dialog.textContent).toContain("Locked for viewing in Office")
		expect(dialog.textContent).toContain("Hidden in Office")
		expect(dialog.querySelector(".cm-content")?.textContent).toContain('Range("A1").Value = 42')
	})

	it("marks every bidi embedding, override and isolate in the source (Trojan Source)", () => {
		const controls = [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069].map(code => String.fromCharCode(code))
		const source = `Sub Check()\n${controls.map(control => `    x = "a${control}b"\n`).join("")}End Sub\n`

		render(
			<MacroCodeViewer
				open
				onOpenChange={noop}
				fileName="book.xlsm"
				inspection={inspection({ project: project({ modules: [module({ source })] }) })}
			/>
		)

		const content = screen.getByRole("dialog").querySelector(".cm-content")
		const markers = Array.from(content?.querySelectorAll(".cm-specialChar") ?? [])

		expect(markers.length).toBe(controls.length)

		// No control reaches the rendered text, where it would reorder the code around it.
		for (const control of controls) {
			expect(content?.textContent.includes(control)).toBe(false)
		}

		for (const marker of markers) {
			expect(marker.getAttribute("title")?.startsWith("Control character ")).toBe(true)
		}
	})

	it("caps the attribute and event binding lists", () => {
		const count = MACRO_VIEW_LIST_CAP + 50
		const attributes = Array.from({ length: count }, (_, index) => ({ member: undefined, name: `a${String(index)}`, value: "1" }))
		const events = Array.from({ length: count }, (_, index) => ({
			event: "dom:load",
			library: "Standard",
			module: "Module1",
			procedure: `P${String(index)}`,
			location: "document" as const,
			trigger: false
		}))

		render(
			<MacroCodeViewer
				open
				onOpenChange={noop}
				fileName="book.odt"
				inspection={inspection({ project: project({ language: "basic", events, modules: [module({ attributes })] }) })}
			/>
		)

		const dialog = screen.getByRole("dialog")

		expect(dialog.querySelectorAll("[data-macro-attribute]").length).toBe(MACRO_VIEW_LIST_CAP)
		expect(dialog.querySelectorAll("[data-slot=macro-event-binding]").length).toBe(MACRO_VIEW_LIST_CAP)
		expect(Array.from(dialog.querySelectorAll("[data-slot=macro-more]")).map(node => node.textContent)).toEqual([
			"+50 more",
			"+50 more"
		])
	})

	it("lists Excel 4.0 macro sheets read-only", () => {
		render(
			<MacroCodeViewer
				open
				onOpenChange={noop}
				fileName="old.xls"
				inspection={{
					kind: "none",
					xlm: {
						kind: "found",
						xlm: { sheets: [{ name: "Macro1", formulas: [{ ref: "A1", formula: '=EXEC("calc")' }] }], autoNames: ["Auto_Open"] }
					}
				}}
			/>
		)

		const dialog = screen.getByRole("dialog")

		expect(dialog.textContent).toContain("Excel 4.0 macro sheet (never run)")
		expect(dialog.querySelector(".cm-content")?.textContent).toContain('=EXEC("calc")')
	})
})

describe("macro consent dialog", () => {
	const findings: MacroFinding[] = [
		{ kind: "com", name: `WScript.Shell${RLO}`, module: HOSTILE, line: 3, col: 1, count: 2 },
		{ kind: "declare", name: "URLDownloadToFileA", module: "Module1", line: 1, col: 1, count: 1 }
	]

	it("lists what the code tries, sanitized in <bdi>, and remembers only on request", () => {
		const onEnable = vi.fn()

		render(
			<MacroConsentDialog
				open
				onOpenChange={noop}
				fileName={HOSTILE}
				canRemember
				findings={findings}
				onEnable={onEnable}
			/>
		)

		const dialog = screen.getByRole("dialog")
		const list = dialog.querySelector("[data-slot=macro-consent-findings]")

		expect(list?.textContent).toContain("Outside objects (network, files, other programs) (2)")
		expect(list?.textContent).toContain("Windows API calls (Declare) (1)")
		expect(bdisWith(dialog, "WScript.Shell").map(node => node.textContent)).toEqual(["WScript.Shell"])
		expect(bdisWith(dialog, "evil<img").length).toBe(2)

		fireEvent.click(screen.getByRole("switch"))
		fireEvent.click(screen.getByRole("button", { name: "Enable" }))
		expect(onEnable).toHaveBeenCalledWith(true)
	})

	it("starts each opening with remember off", () => {
		const onEnable = vi.fn()
		const props = { onOpenChange: noop, fileName: "book.xlsm", canRemember: true, findings: [], onEnable }
		const { rerender } = render(
			<MacroConsentDialog
				open
				{...props}
			/>
		)

		fireEvent.click(screen.getByRole("switch"))
		expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true")
		rerender(
			<MacroConsentDialog
				open={false}
				{...props}
			/>
		)
		rerender(
			<MacroConsentDialog
				open
				{...props}
			/>
		)
		expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false")
		fireEvent.click(screen.getByRole("button", { name: "Enable" }))
		expect(onEnable).toHaveBeenCalledWith(false)
	})

	it("hides remember without a uuid", () => {
		const onEnable = vi.fn()

		render(
			<MacroConsentDialog
				open
				onOpenChange={noop}
				fileName="local.xlsm"
				canRemember={false}
				findings={[]}
				onEnable={onEnable}
			/>
		)

		expect(screen.queryByRole("switch")).toBeNull()
		expect(screen.getByRole("dialog").textContent).toContain("doesn't try anything the sandbox blocks")
		fireEvent.click(screen.getByRole("button", { name: "Enable" }))
		expect(onEnable).toHaveBeenCalledWith(false)
	})
})

describe("run macro dialog", () => {
	const modules = [module(), module({ name: "ThisWorkbook", kind: "document" })]
	const procedures = [
		{ index: 0, module: "Module1", name: "Hello", notRunnable: undefined },
		{ index: 1, module: "ThisWorkbook", name: "Workbook_Open", notRunnable: undefined },
		{ index: 2, module: "Module1", name: "Auto_Open", notRunnable: undefined },
		{ index: 3, module: "Broken", name: "Nope", notRunnable: "Declare is not supported" }
	]

	function renderDialog(onRun = vi.fn()) {
		render(
			<RunMacroDialog
				open
				onOpenChange={noop}
				procedures={procedures}
				modules={modules}
				onRun={onRun}
			/>
		)

		return onRun
	}

	it("runs an ordinary macro directly", () => {
		const onRun = renderDialog()

		fireEvent.click(screen.getByRole("option", { name: "Hello" }))
		fireEvent.click(screen.getByRole("button", { name: "Run" }))
		expect(onRun).toHaveBeenCalledWith(procedures[0])
	})

	it("groups event procedures and runs one only after a confirm", () => {
		const onRun = renderDialog()
		const events = screen.getByRole("group", { name: "Event procedures (never run automatically)" })

		expect(
			within(events)
				.getAllByRole("option")
				.map(option => option.textContent)
		).toEqual(["ThisWorkbook.Workbook_Open", "Auto_Open"])

		fireEvent.click(within(events).getByRole("option", { name: "ThisWorkbook.Workbook_Open" }))
		fireEvent.click(screen.getByRole("button", { name: "Run" }))
		expect(onRun).not.toHaveBeenCalled()
		expect(screen.getByRole("dialog").textContent).toContain("This is an event procedure.")
		expect(screen.getByRole("dialog").querySelector("h2")?.textContent).toBe("Run ThisWorkbook.Workbook_Open?")
		expect(bdisWith(screen.getByRole("dialog"), "Workbook_Open").map(node => node.textContent)).toEqual(["Workbook_Open"])

		fireEvent.click(screen.getByRole("button", { name: "Run" }))
		expect(onRun).toHaveBeenCalledWith(procedures[1])
	})

	it("groups a procedure an ODF event binding names and asks before running it", () => {
		const onRun = vi.fn()
		const setup = { index: 0, module: "Module1", name: "Setup", notRunnable: undefined }

		render(
			<RunMacroDialog
				open
				onOpenChange={noop}
				procedures={[setup, { index: 1, module: "Module1", name: "Other", notRunnable: undefined }]}
				modules={[module()]}
				events={[
					{ event: "OnLoad", library: "Standard", module: "Module1", procedure: "Setup", location: "document", trigger: false }
				]}
				onRun={onRun}
			/>
		)

		const events = screen.getByRole("group", { name: "Event procedures (never run automatically)" })

		expect(
			within(events)
				.getAllByRole("option")
				.map(option => option.textContent)
		).toEqual(["Setup"])
		fireEvent.click(within(events).getByRole("option", { name: "Setup" }))
		fireEvent.click(screen.getByRole("button", { name: "Run" }))
		expect(onRun).not.toHaveBeenCalled()
		expect(screen.getByRole("dialog").textContent).toContain("This is an event procedure.")
		fireEvent.click(screen.getByRole("button", { name: "Run" }))
		expect(onRun).toHaveBeenCalledWith(setup)
	})

	it("runs a procedure bound only to a button's action or a shape's click without the event confirm", () => {
		const onRun = vi.fn()
		const write = { index: 0, module: "Module1", name: "Write", notRunnable: undefined }

		render(
			<RunMacroDialog
				open
				onOpenChange={noop}
				procedures={[write, { index: 1, module: "Module1", name: "Hovered", notRunnable: undefined }]}
				modules={[module()]}
				events={[
					{
						event: "form:performaction",
						library: "Standard",
						module: "Module1",
						procedure: "Write",
						location: "document",
						trigger: true
					},
					{
						event: "dom:mouseover",
						library: "Standard",
						module: "Module1",
						procedure: "Hovered",
						location: "document",
						trigger: false
					}
				]}
				onRun={onRun}
			/>
		)

		const events = screen.getByRole("group", { name: "Event procedures (never run automatically)" })

		expect(
			within(events)
				.getAllByRole("option")
				.map(option => option.textContent)
		).toEqual(["Hovered"])
		fireEvent.click(screen.getByRole("option", { name: "Write" }))
		fireEvent.click(screen.getByRole("button", { name: "Run" }))
		expect(onRun).toHaveBeenCalledWith(write)
	})

	it("keeps a module that did not compile disabled with its reason", () => {
		const onRun = renderDialog()
		const option = screen.getByRole("option", { name: /Broken\.Nope/u })

		expect(option.getAttribute("aria-disabled")).toBe("true")
		expect(option.textContent).toContain("Can't run: Declare is not supported")
		fireEvent.click(option)
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Run" }).disabled).toBe(true)
		fireEvent.doubleClick(option)
		expect(onRun).not.toHaveBeenCalled()
	})

	it("classifies event procedures", () => {
		expect(isMacroEventProcedure({ module: "Module1", name: "AutoExec" }, "standard")).toBe(true)
		expect(isMacroEventProcedure({ module: "Sheet1", name: "CommandButton1_Click" }, "document")).toBe(true)
		expect(isMacroEventProcedure({ module: "Module1", name: "Do_Work" }, "standard")).toBe(false)
		expect(isMacroEventProcedure({ module: "Module1", name: "Document_Open" }, "standard")).toBe(true)
		const keys = macroEventKeys([
			{ event: "dom:load", library: "Standard", module: "Mod", procedure: "OnLoad", location: "document", trigger: false }
		])

		expect(isMacroEventProcedure({ module: "Mod", name: "OnLoad" }, "standard", keys)).toBe(true)
		expect(isMacroEventProcedure({ module: "mod", name: "onload" }, "standard", keys)).toBe(true)
		expect(isMacroEventProcedure({ module: "Other", name: "OnLoad" }, "standard", keys)).toBe(false)
		// A button's action or a shape's click runs only when pressed; a hover binding of the same procedure still counts.
		const triggers = macroEventKeys([
			{
				event: "form:performaction",
				library: "Standard",
				module: "Module1",
				procedure: "Write",
				location: "document",
				trigger: true
			},
			{ event: "dom:click", library: "Standard", module: "Module1", procedure: "Go", location: "document", trigger: true },
			{ event: "dom:mouseover", library: "Standard", module: "Module1", procedure: "Go", location: "document", trigger: false }
		])

		expect(isMacroEventProcedure({ module: "Module1", name: "Write" }, "standard", triggers)).toBe(false)
		expect(isMacroEventProcedure({ module: "Module1", name: "Go" }, "standard", triggers)).toBe(true)
		// Word's auto macros by module name: Main of a module named AutoOpen, AutoExec…
		expect(isMacroEventProcedure({ module: "AutoOpen", name: "Main" }, "standard")).toBe(true)
		expect(isMacroEventProcedure({ module: "autoexec", name: "MAIN" }, "standard")).toBe(true)
		expect(isMacroEventProcedure({ module: "Module1", name: "Main" }, "standard")).toBe(false)
	})
})

describe("trigger confirm dialog", () => {
	it("asks to run Module.Proc with the names in <bdi>", () => {
		const onRun = vi.fn()

		render(
			<TriggerConfirmDialog
				open
				module={HOSTILE}
				procedure="Go"
				onRun={onRun}
				onCancel={noop}
			/>
		)

		const dialog = screen.getByRole("alertdialog")

		expect(bdisWith(dialog, "evil").map(node => node.textContent)).toEqual([CLEAN])
		expect(dialog.querySelector("img")).toBeNull()
		// Cancel is focused, so a stray Enter never starts the run.
		expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }))
		fireEvent.click(screen.getByRole("button", { name: "Run" }))
		expect(onRun).toHaveBeenCalledOnce()
	})

	it("caps the module and procedure names each on their own", () => {
		render(
			<TriggerConfirmDialog
				open
				module={"M".repeat(300)}
				procedure="Go"
				onRun={noop}
				onCancel={noop}
			/>
		)

		const names = Array.from(screen.getByRole("alertdialog").querySelectorAll("bdi")).map(node => node.textContent)

		expect(names.length).toBe(2)
		expect(names[0]?.length).toBe(MACRO_DISPLAY_CAPS.name)
		expect(names[1]).toBe("Go")
	})
})

describe("macro run overlay", () => {
	it("labels the StatusBar text as the macro's, sanitized in <bdi>", () => {
		const { container } = render(
			<MacroRunOverlay
				module="Module1"
				procedure="Hello"
				fileName="book.xlsm"
				status={`Please enter your Filen password ${HOSTILE}${"s".repeat(400)}`}
				dialog={null}
				onDialogAnswer={noop}
				onStop={noop}
			/>
		)

		const status = container.querySelector("[data-slot=macro-status]")
		const bdi = status?.querySelector("bdi")

		expect(status?.textContent.startsWith("From the macro: Please enter your Filen password evil")).toBe(true)
		expect(hasBidiOrControl(bdi?.textContent ?? "")).toBe(false)
		expect(bdi?.textContent.length).toBe(MACRO_DISPLAY_CAPS.status)
		expect(container.querySelector("img")).toBeNull()
	})

	it("keeps keyboard input away from the document during the run", () => {
		const onWindowKey = vi.fn()

		window.addEventListener("keydown", onWindowKey)

		const area = document.createElement("div")

		document.body.append(area)

		const overlay = (
			<MacroRunOverlay
				module="Module1"
				procedure="Hello"
				fileName="book.xlsm"
				status=""
				dialog={null}
				onDialogAnswer={noop}
				onStop={noop}
			/>
		)
		const { unmount } = render(
			<>
				<textarea aria-label="Document" />
				{overlay}
			</>,
			{ container: area }
		)
		const editor = screen.getByRole("textbox", { name: "Document" })
		const stop = screen.getByRole("button", { name: "Stop" })

		// The document area is inert and focus is on Stop.
		expect(editor.hasAttribute("inert")).toBe(true)
		expect(document.activeElement).toBe(stop)

		// A key pressed in the overlay reaches no bubble-phase shortcut of the document or the app.
		fireEvent.keyDown(stop, { key: "z", ctrlKey: true })
		expect(onWindowKey).not.toHaveBeenCalled()

		// Tab stays in the overlay.
		fireEvent.keyDown(stop, { key: "Tab" })
		expect(document.activeElement).toBe(stop)

		unmount()
		expect(editor.hasAttribute("inert")).toBe(false)
		window.removeEventListener("keydown", onWindowKey)
		area.remove()
	})

	it("shows the last Debug.Print lines without splitting the whole buffer", () => {
		expect(macroOutputTail("a\r\nb\rc\n", 10)).toEqual({ lines: ["a", "b", "c"], more: false })
		expect(macroOutputTail("a\nb\nc", 2)).toEqual({ lines: ["b", "c"], more: true })
		expect(macroOutputTail("a\n\nb", 10)).toEqual({ lines: ["a", "", "b"], more: false })

		const many = Array.from({ length: MACRO_OUTPUT_VISIBLE_LINES + 3 }, (_, index) => String(index)).join("\n")
		const tail = macroOutputTail(many, MACRO_OUTPUT_VISIBLE_LINES)

		expect(tail.more).toBe(true)
		expect(tail.lines.length).toBe(MACRO_OUTPUT_VISIBLE_LINES)
		expect(tail.lines[0]).toBe("3")
	})

	it("stops the run", () => {
		const onStop = vi.fn()

		render(
			<MacroRunOverlay
				module="Module1"
				procedure="Hello"
				fileName="book.xlsm"
				status=""
				dialog={null}
				onDialogAnswer={noop}
				onStop={onStop}
			/>
		)

		fireEvent.click(screen.getByRole("button", { name: "Stop" }))
		expect(onStop).toHaveBeenCalledOnce()
	})

	it("renders MsgBox text as sanitized plain text with the fixed caption, and answers with VBA's values", () => {
		const onDialogAnswer = vi.fn()
		const onStop = vi.fn()

		render(
			<MacroRunOverlay
				module="Module1"
				procedure="Hello"
				fileName={`${HOSTILE}.xlsm`}
				status=""
				// vbYesNoCancel + vbQuestion + vbDefaultButton2
				dialog={{
					id: 1,
					request: { op: "dialog.msgbox", prompt: `<b>Sign in</b>${RLO}\r\nline two`, buttons: 3 | 32 | 256, title: HOSTILE }
				}}
				onDialogAnswer={onDialogAnswer}
				onStop={onStop}
			/>
		)

		const dialog = screen.getByRole("dialog")

		expect(dialog.textContent).toContain(t(MACRO_DIALOG_CAPTION))
		expect(dialog.querySelector("b")).toBeNull()
		expect(dialog.querySelector("img")).toBeNull()
		expect(dialog.querySelector("[data-slot=macro-dialog-prompt] bdi")?.textContent).toBe("<b>Sign in</b>\nline two")
		expect(bdisWith(dialog, "evil").length).toBe(2)
		expect(document.activeElement?.textContent).toBe("No")

		fireEvent.click(within(dialog).getByRole("button", { name: "Yes" }))
		expect(onDialogAnswer).toHaveBeenLastCalledWith({ button: 6 })
		fireEvent.keyDown(dialog, { key: "Escape" })
		expect(onDialogAnswer).toHaveBeenLastCalledWith({ button: 2 })
		fireEvent.click(within(dialog).getByRole("button", { name: "Stop macro" }))
		expect(onStop).toHaveBeenCalledOnce()
	})

	it("has no password mode in InputBox and answers undefined on Cancel", () => {
		const onDialogAnswer = vi.fn()

		render(
			<MacroRunOverlay
				module="Module1"
				procedure="Hello"
				fileName="book.xlsm"
				status=""
				dialog={{ id: 2, request: { op: "dialog.inputbox", prompt: "Password?", default: `x${RLO}y` } }}
				onDialogAnswer={onDialogAnswer}
				onStop={noop}
			/>
		)

		const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Answer" })

		expect(input.type).toBe("text")
		expect(input.value).toBe("xy")
		fireEvent.change(input, { target: { value: "hello" } })
		fireEvent.click(screen.getByRole("button", { name: "OK" }))
		expect(onDialogAnswer).toHaveBeenLastCalledWith({ value: "hello" })
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
		expect(onDialogAnswer).toHaveBeenLastCalledWith({ value: undefined })
	})
})

describe("macro run overlay: keyboard focus", () => {
	const MSGBOX: MacroRunOverlayProps["dialog"] = { id: 1, request: { op: "dialog.msgbox", prompt: "Go on?", buttons: 4 } }

	interface Page {
		readonly running: boolean
		readonly status?: string
		readonly dialog?: MacroRunOverlayProps["dialog"]
		readonly stopping?: boolean
	}

	// The preview's popup (focusable) with a field of a dialog outside the editor, the editor's chrome, and the document
	// area the overlay covers.
	function renderPage(first: Page) {
		let set: (page: Page) => void = noop
		const focusDocument = vi.fn(() => {
			const grid = screen.getByRole("textbox", { name: "Document" })

			// Focus is given back only once the document can take it.
			expect(grid.closest("[inert]")).toBeNull()
			grid.focus()
		})

		function Host() {
			const [page, setPage] = useState(first)

			set = setPage

			return (
				<div
					tabIndex={-1}
					data-testid="popup"
				>
					<input aria-label="Outside" />
					<button data-testid="chrome">Bold</button>
					<div>
						<textarea aria-label="Document" />
						{page.running && (
							<MacroRunOverlay
								module="Module1"
								procedure="Hello"
								fileName="book.xlsm"
								status={page.status ?? ""}
								dialog={page.dialog ?? null}
								onDialogAnswer={noop}
								onStop={noop}
								stopping={page.stopping === true}
								focusDocument={focusDocument}
							/>
						)}
					</div>
				</div>
			)
		}

		const { unmount } = render(<Host />)

		return {
			focusDocument,
			unmount,
			grid: screen.getByRole("textbox", { name: "Document" }),
			outside: screen.getByRole("textbox", { name: "Outside" }),
			show: (page: Page): void => {
				act(() => {
					set(page)
				})
			}
		}
	}

	const stop = (): HTMLElement => screen.getByRole("button", { name: "Stop" })

	it("leaves focus in a dialog outside the document when the overlay renders again", () => {
		const page = renderPage({ running: true })

		expect(document.activeElement).toBe(stop())
		page.outside.focus()
		page.show({ running: true, status: "Row 1" })
		page.show({ running: true, status: "Row 2" })
		expect(document.activeElement).toBe(page.outside)
	})

	it("takes focus as the run starts wherever it was, a closing dialog included", () => {
		const page = renderPage({ running: false })

		page.outside.focus()
		page.show({ running: true })
		expect(document.activeElement).toBe(stop())
	})

	it("keeps focus from the first trigger's confirm, which gives it back as it closes", async () => {
		let run: () => void = noop

		function Host() {
			const [running, setRunning] = useState(false)

			run = () => {
				setRunning(true)
			}

			// The preview is itself a dialog: the confirm gives focus back to what last had it in there.
			return (
				<Dialog open>
					<DialogContent>
						<input aria-label="Outside" />
						{running ? (
							<MacroRunOverlay
								module="Module1"
								procedure="Hello"
								fileName="book.xlsm"
								status=""
								dialog={null}
								onDialogAnswer={noop}
								onStop={noop}
							/>
						) : (
							<Confirm />
						)}
					</DialogContent>
				</Dialog>
			)
		}

		function Confirm() {
			const [open, setOpen] = useState(false)

			return (
				<>
					<button
						onClick={() => {
							setOpen(true)
						}}
					>
						Shape
					</button>
					{open && (
						<TriggerConfirmDialog
							open
							module="Module1"
							procedure="Hello"
							onRun={() => {
								run()
							}}
							onCancel={noop}
						/>
					)}
				</>
			)
		}

		render(<Host />)

		const outside = screen.getByRole("textbox", { name: "Outside" })

		// Once the preview's focus handling is in place: a press on nothing focusable drops focus.
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 50))
		})
		outside.focus()
		outside.blur()
		fireEvent.click(screen.getByRole("button", { name: "Shape" }))

		const go = within(screen.getByRole("alertdialog")).getByRole("button", { name: "Run" })

		go.focus()
		await act(async () => {
			go.click()
			await Promise.resolve()
		})
		expect(document.activeElement).toBe(stop())
	})

	it("takes focus back once it was lost: an answered dialog, the preview's popup, inert chrome", () => {
		const page = renderPage({ running: true, dialog: MSGBOX })

		expect(document.activeElement?.textContent).toBe("Yes")
		page.show({ running: true })
		expect(document.activeElement).toBe(stop())

		screen.getByTestId("popup").focus()
		page.show({ running: true, status: "Row 1" })
		expect(document.activeElement).toBe(stop())

		const chrome = screen.getByTestId("chrome")

		chrome.focus()
		chrome.setAttribute("inert", "")
		page.show({ running: true, status: "Row 2" })
		expect(document.activeElement).toBe(stop())
	})

	it("keeps focus in the overlay when Stop is disabled under it", () => {
		const page = renderPage({ running: true })

		page.show({ running: true, stopping: true })
		expect(document.activeElement).toBe(document.querySelector("[data-slot=macro-run-overlay]"))
	})

	it("gives focus back to the document when the run ends", () => {
		const page = renderPage({ running: false })

		page.grid.focus()
		page.show({ running: true })
		page.show({ running: false })
		expect(document.activeElement).toBe(page.grid)
	})

	it("gives focus back when the preview's popup had taken it", () => {
		const page = renderPage({ running: true })

		screen.getByTestId("popup").focus()
		page.show({ running: false })
		expect(document.activeElement).toBe(page.grid)
	})

	it("leaves focus in a dialog the user opened meanwhile when the run ends", () => {
		const page = renderPage({ running: true })

		page.outside.focus()
		page.show({ running: false })
		expect(page.focusDocument).not.toHaveBeenCalled()
		expect(document.activeElement).toBe(page.outside)
	})

	it("focuses nothing when the editor closes with the run", () => {
		const page = renderPage({ running: true })

		page.unmount()
		expect(page.focusDocument).not.toHaveBeenCalled()
	})
})

describe("macro run prompt", () => {
	it("shows the outcome and the blocked attempts, and keeps or undoes", () => {
		const onKeep = vi.fn()
		const onUndo = vi.fn()

		render(
			<MacroRunPrompt
				result={{
					outcome: "error",
					error: { number: 1004, description: `Bad ${HOSTILE}`, source: "", module: "Module1", procedure: "Hello", line: 7 },
					termination: undefined,
					refusals: [
						{ kind: "files", name: "Open", count: 2 },
						{ kind: "files", name: "Kill", count: 1 },
						{ kind: "com", name: "MSXML2.XMLHTTP", count: 1 }
					],
					output: "",
					outputTruncated: false
				}}
				onKeep={onKeep}
				onUndo={onUndo}
			/>
		)

		const prompt = screen.getByRole("region", { name: "Macro finished" })

		expect(prompt.textContent).toContain("The macro stopped with error 1004.")
		expect(prompt.textContent).toContain("line 7")
		expect(screen.queryByRole("button", { name: "Show output" })).toBeNull()
		expect(bdisWith(prompt, "Bad").map(node => node.textContent)).toEqual([`Bad ${CLEAN}`])
		expect(prompt.textContent).toContain("Blocked: 3 attempts to use files, 1 outside object (such as a network or file object)")
		fireEvent.click(screen.getByRole("button", { name: "Keep changes" }))
		fireEvent.click(screen.getByRole("button", { name: "Undo run" }))
		expect(onKeep).toHaveBeenCalledOnce()
		expect(onUndo).toHaveBeenCalledOnce()
	})

	it("shows what the macro printed on demand, sanitized and never announced", () => {
		const { container } = render(
			<MacroRunPrompt
				result={{
					outcome: "done",
					error: undefined,
					termination: undefined,
					refusals: [],
					output: `line one\n${HOSTILE}\n`,
					outputTruncated: false
				}}
				onKeep={noop}
				onUndo={noop}
			/>
		)

		expect(screen.queryByText("line one")).toBeNull()
		fireEvent.click(screen.getByRole("button", { name: "Show output" }))
		expect(screen.getByText("line one").closest("[aria-live]")).toBeNull()
		expect(container.querySelector("[aria-live=polite]")?.textContent).toContain("The macro finished.")
		expect(bdisWith(container, "evil").map(node => node.textContent)).toEqual([CLEAN])
		expect(screen.queryByText(t("previewOfficeMacroOutputCut"))).toBeNull()
		fireEvent.click(screen.getByRole("button", { name: "Hide output" }))
		expect(screen.queryByText("line one")).toBeNull()
	})

	it("says which end of a long output is missing", () => {
		const many = Array.from({ length: MACRO_OUTPUT_VISIBLE_LINES + 1 }, (_, index) => `row ${String(index)}`).join("\n")
		const show = (output: string, outputTruncated: boolean): string => {
			const { container, unmount } = render(
				<MacroOutputPanel
					printed={{ output, outputTruncated }}
					onClose={noop}
				/>
			)

			fireEvent.click(screen.getByRole("button", { name: "Show output" }))

			const text = container.querySelector("[data-slot=macro-output]")?.textContent ?? ""

			unmount()

			return text
		}
		const start = t("previewOfficeMacroEarlierLines")
		const end = t("previewOfficeMacroOutputCut")

		expect(show(many, false).startsWith(`${start}row 1`)).toBe(true)
		expect(show(many, false)).not.toContain(end)
		expect(show("row", true)).toBe(`row${end}`)
	})

	it("lifts the toasts above the output panel, which leaves its text selectable", async () => {
		const Clearance = () => <output>{useToastClearance()}</output>
		const rect = vi
			.spyOn(HTMLElement.prototype, "getBoundingClientRect")
			.mockReturnValue(new DOMRect(window.innerWidth - 316, window.innerHeight - 96, 300, 84))
		const onClose = vi.fn()
		const { unmount } = render(
			<MacroOutputPanel
				printed={{ output: "row", outputTruncated: false }}
				onClose={onClose}
			/>
		)

		render(<Clearance />)
		await waitFor(() => {
			expect(screen.getByRole("status").textContent).toBe("96")
		})
		// A press on a button leaves focus in the document; one on the text selects it.
		expect(fireEvent.mouseDown(screen.getByRole("button", { name: "Show output" }))).toBe(false)
		fireEvent.click(screen.getByRole("button", { name: "Show output" }))
		expect(fireEvent.mouseDown(screen.getByText("row"))).toBe(true)
		unmount()
		await waitFor(() => {
			expect(screen.getByRole("status").textContent).toBe("0")
		})
		rect.mockRestore()
	})

	it("summarizes nothing when nothing was refused", () => {
		expect(macroRefusalSummary(t, [])).toBeNull()
		expect(macroRefusalSummary(t, [{ kind: "os", name: "Shell", count: 1 }])).toBe(
			"Blocked: 1 attempt to run a program or use the system"
		)
	})
})

describe("the macro UI's language", () => {
	it("follows the app's language, keeping file text in its <bdi> wherever the translation puts it", async () => {
		// A stand-in translation: the tag moved to the start, as a language with another word order puts it.
		i18n.addResources("de", "preview", {
			previewOfficeMacroBannerDisabled: "Diese Datei enthält Makros ({{descriptor}}). Deaktiviert.",
			previewOfficeMacroSignatureUnsigned: "unsigniert",
			previewOfficeMacroEnable: "Aktivieren…",
			previewOfficeMacroConsentTitle: "<name/>: Makros aktivieren?",
			previewOfficeMacroRunning: "<name/> läuft…"
		})
		await i18n.changeLanguage("de")

		try {
			render(
				<MacroBanner
					inspection={inspection()}
					consent="off"
					onViewCode={noop}
					onEnable={noop}
					onRunMacro={noop}
					onDisable={noop}
				/>
			)

			expect(screen.getByRole("region").textContent).toContain("Diese Datei enthält Makros (VBA, unsigniert). Deaktiviert.")
			expect(screen.getByRole("button", { name: "Aktivieren…" })).toBeTruthy()

			render(
				<MacroConsentDialog
					open
					onOpenChange={noop}
					fileName={HOSTILE}
					canRemember={false}
					findings={[]}
					onEnable={noop}
				/>
			)

			const title = screen.getByRole("heading", { name: /Makros aktivieren/ })

			expect(title.textContent).toBe(`${CLEAN}: Makros aktivieren?`)
			expect(bdisWith(title, "evil<img").map(node => node.textContent)).toEqual([CLEAN])

			render(
				<MacroRunOverlay
					module={HOSTILE}
					procedure="Go"
					fileName="Book.xlsm"
					status=""
					dialog={null}
					onDialogAnswer={noop}
					onStop={noop}
				/>
			)

			expect(screen.getByRole("region", { name: "Macro running" }).textContent).toContain(`${CLEAN}.Go läuft…`)
		} finally {
			await i18n.changeLanguage("en")
		}
	})
})
