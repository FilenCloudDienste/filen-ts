import { useEffect, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { odfPasswordState } from "@filen/office/core/odf"
import { bytesSource } from "@filen/office/core/opc"
import type { DocxPasswordCheck, DocxRtfDocument } from "@filen/office/dom/docx/rtf"
import type { DocxEditingBackend } from "@/features/preview/lib/docxEditing"
import { docxOdt, docxRtf } from "@/features/preview/lib/docxEngine"
import { rtfEditingBackend } from "@/features/preview/lib/rtfEditing"
import { PreviewLoading, PreviewUnsupportedState } from "@/features/preview/components/previewErrorState"
import { DocxPasswordGate, type PasswordVerdict } from "@/features/preview/components/docxPasswordPrompt"
import type { PasswordIntegrity } from "@/features/preview/components/docxToolbar"
import type { DocxContent } from "@/features/preview/components/docxViewer"
import type { DriveItem } from "@/features/drive/lib/item"
import { log } from "@/lib/log"

// An RTF file in the docx viewer (or an OpenDocument text file opened for editing, or a password-encrypted one): read
// in the docx worker into the package the viewer opens where it is held (none of it on the page), then `children`
// with it. To be edited the editor takes its own copy and opens on it while the document is proved there (blocks the
// writer cannot write stay locked; editing starts once it is known), and saves are written back in the file's format
// there (rtfEditing.ts), an encrypted one sealed again with its password. Released when the preview closes. An
// OpenDocument file shown only is probed here first: without a password it shows `unopened` (the viewer); one the
// writer cannot hold (damaged, an encryption not read) shows `unopened` too, the viewer telling why. A document a
// password opened is held until the preview closes or its bytes change: switching between viewing and editing
// prepares it again without asking for the password.

export interface RtfOpened {
	// The viewer's source: the package where the worker holds it. One object per opening: another opens it again.
	readonly content: DocxContent
	// A copy of the package the viewer shows (Download as ▸ PDF), and what the file shows that it leaves out.
	readonly take: () => Promise<Uint8Array>
	readonly untranslated: number
	// The document holds LibreOffice Basic or script libraries (an ODT), and a copy of the plain package they are read
	// from (a password-encrypted file's decrypted one).
	readonly macros: boolean
	readonly macroPackage: () => Promise<Uint8Array>
	// Set when the document is opened for editing: the editor's copy of the package, its proof and writer.
	readonly editing: { readonly docx: Uint8Array; readonly backend: DocxEditingBackend } | undefined
	// Opened with its password: whether the whole package was authenticated as one.
	readonly integrity: PasswordIntegrity | undefined
	// Opened with its password: whether a password opens the file held (Download as ▸ PDF asks for it again).
	readonly checkPassword: ((password: string, signal: AbortSignal) => Promise<DocxPasswordCheck>) | undefined
}

type State =
	| { readonly kind: "reading" }
	| { readonly kind: "locked" }
	// A password opened the document; it is being prepared for the viewer or the editor.
	| { readonly kind: "preparing" }
	// `edit`: what it was prepared for; another value shows loading until it is prepared again.
	| { readonly kind: "ready"; readonly opened: RtfOpened; readonly edit: boolean }
	| { readonly kind: "failed" }
	| { readonly kind: "unopened" }

interface Held {
	readonly bytes: Uint8Array
	readonly state: State
	// The document a password opened for these bytes, held across edit switches.
	readonly unlocked: DocxRtfDocument | null
}

// `next` for these bytes; a state for bytes since replaced stays.
function settled(bytes: Uint8Array, next: State): (previous: Held) => Held {
	return previous => (previous.bytes === bytes ? { ...previous, state: next } : previous)
}

// The opened document as the viewer (or, to be edited, the editor) takes it: the editor's copy and the proof asked in
// this order, as the worker hands out the copy before the proof takes it over. `onProofFailed`: a failed proof fails
// the preview, the editor open or not.
async function prepared(
	document: DocxRtfDocument,
	edit: boolean,
	format: "rtf" | "odt",
	signal: AbortSignal,
	onProofFailed: () => void
): Promise<RtfOpened> {
	const integrity = document.integrity
	const check = document.checkPassword
	const checkPassword =
		check === undefined ? undefined : (password: string, checkSignal: AbortSignal) => check(password, { signal: checkSignal })

	const content: DocxContent = { host: document.host, bytes: document.bytes, file: null }
	const take = () => document.take()
	const untranslated = document.untranslated
	const macros = document.macros
	const macroPackage = () => document.macroPackage()

	if (!edit) {
		return {
			content,
			take,
			untranslated,
			macros,
			macroPackage,
			editing: undefined,
			integrity,
			checkPassword
		}
	}

	const taking = document.take()
	const locked = document.prove()

	// The release on close rejects it too: ignored.
	void locked.catch((error: unknown) => {
		if (signal.aborted) {
			return
		}

		log.error("docx", `proving an ${format === "odt" ? "OpenDocument" : "RTF"} document failed`, error)
		onProofFailed()
	})

	const docx = await taking

	return {
		content,
		take,
		untranslated,
		macros,
		macroPackage,
		editing: { docx, backend: rtfEditingBackend(document, locked, format === "odt" ? "ODT" : "RTF") },
		integrity,
		checkPassword
	}
}

export function RtfDocument({
	item,
	name,
	bytes,
	edit,
	format: formatProp,
	unopened,
	children
}: {
	item: DriveItem
	// The file's name, for the password prompt.
	name: string
	bytes: Uint8Array
	edit: boolean
	format?: "rtf" | "odt"
	unopened?: () => ReactNode
	children: (opened: RtfOpened) => ReactNode
}) {
	// Not a parameter default: the React Compiler skips a component that has one.
	const format = formatProp ?? "rtf"
	const { t } = useTranslation("preview")
	const fallback = unopened !== undefined
	const [state, setState] = useState<Held>({
		bytes,
		state: { kind: "reading" },
		unlocked: null
	})
	// Documents a password opened and not yet released: released when the preview unmounts (one whose state never
	// committed included).
	const [unlocks] = useState(() => new Set<DocxRtfDocument>())
	let current = state

	if (state.bytes !== bytes) {
		current = { bytes, state: { kind: "reading" }, unlocked: null }
		setState(current)
	}

	const unlocked = current.unlocked

	useEffect(() => {
		// A document a password opened is prepared below, for viewing and editing alike.
		if (unlocked !== null) {
			return
		}

		const controller = new AbortController()
		let held: DocxRtfDocument | undefined
		let proofFailed = false
		let next: State | undefined
		const fail = (): void => {
			proofFailed = true
			setState(settled(bytes, { kind: "failed" }))
		}

		const read = async (): Promise<RtfOpened | undefined> => {
			// Shown only, an OpenDocument file is read by the viewer itself unless it needs a password.
			if (format === "odt" && !edit) {
				const needs = await odfPasswordState(bytesSource(bytes))

				next = needs === "password" ? { kind: "locked" } : { kind: "unopened" }

				return undefined
			}

			const opened = await (format === "odt" ? docxOdt : docxRtf).open(bytes, { signal: controller.signal })

			if (opened.kind !== "opened") {
				if (opened.kind === "notRtf") {
					next = opened.lock === "needsPassword" ? { kind: "locked" } : fallback ? { kind: "unopened" } : undefined
				}

				return undefined
			}

			held = opened.document

			if (controller.signal.aborted) {
				return undefined
			}

			return prepared(opened.document, edit, format, controller.signal, fail)
		}

		read().then(
			opened => {
				if (controller.signal.aborted) {
					return
				}

				setState(
					settled(
						bytes,
						opened === undefined
							? (next ?? { kind: "failed" })
							: proofFailed
								? { kind: "failed" }
								: { kind: "ready", opened, edit }
					)
				)
			},
			(error: unknown) => {
				log.error("docx", `reading an ${format === "odt" ? "OpenDocument" : "RTF"} document failed`, error)

				if (!controller.signal.aborted) {
					setState(settled(bytes, { kind: "failed" }))
				}
			}
		)

		return () => {
			controller.abort()
			held?.release()
		}
	}, [bytes, edit, format, fallback, unlocked])

	// The document a password opened, prepared for the viewer or the editor (again on each edit switch).
	useEffect(() => {
		if (unlocked === null) {
			return
		}

		const controller = new AbortController()
		let proofFailed = false
		const fail = (): void => {
			proofFailed = true
			setState(settled(bytes, { kind: "failed" }))
		}

		prepared(unlocked, edit, format, controller.signal, fail).then(
			opened => {
				if (!controller.signal.aborted) {
					setState(settled(bytes, proofFailed ? { kind: "failed" } : { kind: "ready", opened, edit }))
				}
			},
			(error: unknown) => {
				log.error("docx", "taking an encrypted OpenDocument document failed", error)

				if (!controller.signal.aborted) {
					setState(settled(bytes, { kind: "failed" }))
				}
			}
		)

		return () => {
			controller.abort()
		}
	}, [unlocked, bytes, edit, format])

	// Released once nothing shows it: the preview closed or its bytes changed.
	useEffect(() => {
		if (unlocked === null) {
			return
		}

		return () => {
			if (unlocks.delete(unlocked)) {
				unlocked.release()
			}
		}
	}, [unlocked, unlocks])

	useEffect(
		() => () => {
			for (const document of unlocks) {
				document.release()
			}

			unlocks.clear()
		},
		[unlocks]
	)

	// Each try opens the file again with the password where the worker holds it; nothing is kept between tries.
	const verify = async (password: string, signal: AbortSignal): Promise<PasswordVerdict> => {
		const opened = await docxOdt.open(bytes, { signal, password }).catch((error: unknown) => {
			log.error("docx", "opening an encrypted OpenDocument document failed", error)

			return { kind: "notRtf", lock: "damaged" } as const
		})

		if (opened.kind === "aborted") {
			return "aborted"
		}

		if (opened.kind === "notRtf") {
			if (opened.lock === "wrongPassword") {
				return "wrong"
			}

			// The password verified, then the file could not be read (or the encryption is not read): no prompt helps.
			setState(settled(bytes, fallback ? { kind: "unopened" } : { kind: "failed" }))

			return "aborted"
		}

		if (signal.aborted) {
			opened.document.release()

			return "aborted"
		}

		unlocks.add(opened.document)
		setState(previous => (previous.bytes === bytes ? { bytes, state: { kind: "preparing" }, unlocked: opened.document } : previous))

		return "accepted"
	}

	switch (current.state.kind) {
		case "reading":
		case "preparing":
			return <PreviewLoading />
		case "locked":
			return (
				<DocxPasswordGate
					title={t("previewDocxPasswordTitle")}
					body={t("previewDocxPasswordBody", { name })}
					wrongMessage={t("previewDocxPasswordWrong")}
					label={t("previewDocxPasswordLabel")}
					submitLabel={t("previewDocxPasswordSubmit")}
					progressLabel={t("previewDocxPasswordUnlocking")}
					message={t("previewDocxNeedsPassword")}
					enterLabel={t("previewDocxEnterPassword")}
					verify={verify}
				/>
			)
		case "failed":
			return (
				<PreviewUnsupportedState
					item={item}
					message={t("previewDocxLoadFailed")}
				/>
			)
		case "unopened":
			return unopened?.() ?? null
		case "ready":
			// Prepared for the other mode: its document may be released already.
			return current.state.edit === edit ? children(current.state.opened) : <PreviewLoading />
	}
}
