import { useEffect, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { textSpellingMenu, type TextEditing, type TextSpellingMenu } from "@filen/office/react/presentation"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu"

// The context menu items on a marked word (its corrections, Ignore All, Add to Dictionary; a repeated word's
// Delete and Ignore), as in the document editor.

const MAX_SUGGESTIONS = 6

export function TextSpellingMenuItems({ menu }: { menu: TextSpellingMenu }) {
	const { t } = useTranslation("preview")
	// The corrections of this menu's word (undefined while they are looked up).
	const [found, setFound] = useState<{ readonly menu: TextSpellingMenu; readonly suggestions: readonly string[] } | null>(null)
	const suggestions = found?.menu === menu ? found.suggestions : undefined

	useEffect(() => {
		if (menu.issue.kind !== "spelling") return

		let live = true

		menu.suggestions().then(
			list => {
				if (live) setFound({ menu, suggestions: list.slice(0, MAX_SUGGESTIONS) })
			},
			() => {
				if (live) setFound({ menu, suggestions: [] })
			}
		)

		return () => {
			live = false
		}
	}, [menu])

	if (menu.issue.kind === "repeated") {
		return (
			<>
				<ContextMenuItem
					disabled={!menu.editable}
					onClick={() => {
						menu.replace("")
					}}
				>
					{t("previewDocxSpellingDeleteRepeated")}
				</ContextMenuItem>
				<ContextMenuItem
					onClick={() => {
						menu.ignoreAll()
					}}
				>
					{t("previewDocxSpellingIgnoreRepeated")}
				</ContextMenuItem>
			</>
		)
	}

	return (
		<>
			{suggestions === undefined ? (
				<ContextMenuItem disabled>{t("previewDocxSpellingLoading")}</ContextMenuItem>
			) : suggestions.length === 0 ? (
				<ContextMenuItem disabled>{t("previewDocxSpellingNone")}</ContextMenuItem>
			) : (
				suggestions.map(suggestion => (
					<ContextMenuItem
						key={suggestion}
						className="font-medium"
						disabled={!menu.editable}
						onClick={() => {
							menu.replace(suggestion)
						}}
					>
						{suggestion}
					</ContextMenuItem>
				))
			)}
			<ContextMenuItem
				onClick={() => {
					menu.ignoreAll()
				}}
			>
				{t("previewDocxSpellingIgnoreAll")}
			</ContextMenuItem>
			<ContextMenuItem
				onClick={() => {
					void menu.addToDictionary()
				}}
			>
				{t("previewDocxSpellingAdd")}
			</ContextMenuItem>
		</>
	)
}

// Around a text body that has no menu of its own (the notes being edited): a right click on a marked word opens its
// spelling menu; anywhere else the browser's own menu shows.
export function TextSpellingContextMenu({ editing, children }: { editing: TextEditing | undefined; children: ReactNode }) {
	const [menu, setMenu] = useState<TextSpellingMenu | null>(null)

	return (
		<ContextMenu>
			<ContextMenuTrigger
				render={<div className="contents" />}
				onContextMenu={event => {
					const found = textSpellingMenu(editing?.active, event.nativeEvent)

					if (found === undefined) {
						// Kept from the menu's handler and from its listener on the document.
						event.preventBaseUIHandler()
						event.stopPropagation()

						return
					}

					setMenu(found)
				}}
				onTouchStart={event => {
					event.preventBaseUIHandler()
				}}
			>
				{children}
			</ContextMenuTrigger>
			<ContextMenuContent data-preview-surface>{menu === null ? null : <TextSpellingMenuItems menu={menu} />}</ContextMenuContent>
		</ContextMenu>
	)
}
