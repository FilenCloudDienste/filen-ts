import type { ComponentProps } from "react"
import { useTranslation } from "react-i18next"
import View, { GestureHandlerScrollView, CrossGlassContainerView } from "@/components/ui/view"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import { PressableOpacity } from "@/components/ui/pressables"
import FontAwesome6 from "@expo/vector-icons/FontAwesome6"
import Menu, { type MenuButton } from "@/components/ui/menu"
import useRichtextStore from "@/stores/useRichtext.store"
import type { TextEditorEvents } from "@/components/textEditor"
import type { QuillFormats, HeaderLevel } from "@/components/textEditor/richText/dom"
import { listKind, type ListKind } from "@/components/textEditor/richText/quillFormats"
import Text from "@/components/ui/text"
import prompts from "@/lib/prompts"
import alerts from "@/lib/alerts"
import { cn, typedRichTextLinkUrl } from "@filen/shared"
import { Platform, type AccessibilityProps } from "react-native"
import logger from "@/lib/logger"
import useOpenExternalLink from "@/hooks/useOpenExternalLink"

// Compact sizing tuned for the native stack header bar (~44pt iOS / ~56dp
// Android). Slightly smaller than the old floating toolbar so all 9 buttons
// fit inside the title slot's horizontal budget on common phone widths; a
// ScrollView absorbs the rest on narrow devices.
const ICON_SIZE = 16
const BUTTON_CLASS = "flex-row items-center justify-center shrink-0 size-8"

// Spread because pressto leaves importantForAccessibility out of its prop type, although it does reach native.
const HIDDEN_FROM_SCREEN_READERS = {
	accessible: false,
	importantForAccessibility: "no-hide-descendants"
} satisfies AccessibilityProps

type IconName = ComponentProps<typeof FontAwesome6>["name"]

type ToggleEventType = Extract<
	TextEditorEvents["type"],
	"quillToggleBold" | "quillToggleItalic" | "quillToggleUnderline" | "quillToggleCodeBlock" | "quillToggleBlockquote"
>

const TOGGLE_EVENT: Partial<Record<keyof QuillFormats, ToggleEventType>> = {
	bold: "quillToggleBold",
	italic: "quillToggleItalic",
	underline: "quillToggleUnderline",
	"code-block": "quillToggleCodeBlock",
	blockquote: "quillToggleBlockquote"
}

const ICON = {
	header: "heading",
	bold: "bold",
	italic: "italic",
	underline: "underline",
	link: "link",
	"code-block": "code",
	blockquote: "quote-right"
} as const satisfies Partial<Record<keyof QuillFormats, IconName>>

const LIST_ICON: Record<ListKind, IconName> = {
	ordered: "list-ol",
	bullet: "list-ul",
	checklist: "list-check"
}

const LIST_LABEL = {
	ordered: "ordered_list",
	bullet: "bullet_list",
	checklist: "checklist"
} as const satisfies Record<ListKind, string>

const LABEL = {
	header: "format_heading",
	bold: "format_bold",
	italic: "format_italic",
	underline: "format_underline",
	"code-block": "format_code_block",
	link: "format_link",
	blockquote: "format_quote",
	list: "format_list"
} as const satisfies Partial<Record<keyof QuillFormats, string>>

type ButtonType = keyof typeof LABEL

const BUTTON_TYPES: ButtonType[] = ["header", "bold", "italic", "underline", "code-block", "link", "blockquote", "list"]

const Button = ({ type, dispatch }: { type: ButtonType; dispatch: (event: TextEditorEvents) => void }) => {
	const openExternalLink = useOpenExternalLink("textEditor")

	const { t } = useTranslation()
	const active = useRichtextStore(state => state.formats[type])
	const list = useRichtextStore(state => (type === "list" ? listKind(state.formats.list) : null))
	const href = useRichtextStore(state => (type === "link" && typeof state.formats.link === "string" ? state.formats.link : undefined))
	const level = type === "header" && typeof active === "number" ? active : null
	const textForeground = useResolveClassNames("text-foreground")
	const textPrimary = useResolveClassNames("text-primary")

	const promptForLink = (options: { title: string; okText: string; defaultValue?: string }) => {
		prompts
			.input({
				...options,
				message: t("enter_url"),
				cancelText: t("cancel")
			})
			.then(response => {
				if (response.cancelled || !response.value.trim()) {
					return
				}

				const url = typedRichTextLinkUrl(response.value)

				if (url === null) {
					alerts.error(t("cannot_open_link"))

					return
				}

				dispatch({
					type: "quillAddLink",
					data: url
				})
			})
	}

	const menuButtons = ((): MenuButton[] => {
		switch (type) {
			case "header": {
				return [
					...Array.from({ length: 6 }, (_, i) => ({
						id: `header-${i + 1}`,
						title: String(i + 1),
						icon: "headerH" as const,
						onPress: () => {
							dispatch({ type: "quillToggleHeader", data: (i + 1) as HeaderLevel })
						}
					})),
					{
						id: "header-normal",
						title: t("normal"),
						icon: "text" as const,
						onPress: () => {
							dispatch({
								type: "quillRemoveHeader"
							})
						}
					}
				]
			}

			case "link": {
				if (!active) {
					return []
				}

				return [
					...(href !== undefined
						? [
								{
									id: "open",
									title: t("open"),
									icon: "openExternal" as const,
									onPress: () => {
										// The href comes from note content, which can be authored by another user, and
										// arrives over the WebView bridge. It goes through the same funnel as every
										// other untrusted link rather than straight to the OS — this was the one link
										// surface in the app with no scheme check and no confirmation.
										openExternalLink(href).catch(e =>
											logger.warn("textEditor", "failed to open a link from the richtext toolbar", { error: e })
										)
									}
								}
							]
						: []),
					{
						id: "edit",
						title: t("edit"),
						icon: "edit" as const,
						onPress: () => {
							promptForLink({
								title: t("edit_link"),
								okText: t("save"),
								defaultValue: href
							})
						}
					},
					{
						id: "remove",
						title: t("remove"),
						icon: "minus" as const,
						onPress: () => {
							dispatch({
								type: "quillRemoveLink"
							})
						}
					}
				]
			}

			case "list": {
				return [
					{
						id: "ordered",
						title: t("ordered_list"),
						icon: "listOrdered" as const,
						onPress: () => {
							dispatch({
								type: "quillToggleList",
								data: "ordered"
							})
						}
					},
					{
						id: "bullet",
						title: t("bullet_list"),
						icon: "listBullet" as const,
						onPress: () => {
							dispatch({
								type: "quillToggleList",
								data: "bullet"
							})
						}
					},
					{
						id: "checklist",
						title: t("checklist"),
						icon: "checklist" as const,
						onPress: () => {
							dispatch({
								type: "quillToggleList",
								data: "checklist"
							})
						}
					},
					...(active
						? [
								{
									id: "remove",
									title: t("remove"),
									icon: "minus" as const,
									onPress: () => {
										dispatch({
											type: "quillRemoveList"
										})
									}
								}
							]
						: [])
				]
			}

			default: {
				return []
			}
		}
	})()

	const onPress = () => {
		if (type !== "link") {
			const event = TOGGLE_EVENT[type]

			if (event) {
				dispatch({
					type: event
				})
			}

			return
		}

		if (active) {
			return
		}

		promptForLink({
			title: t("insert_link"),
			okText: t("insert")
		})
	}

	const hasMenu = menuButtons.length > 0

	const accessibility = {
		accessibilityRole: "button",
		accessibilityLabel: level !== null ? t("format_heading_level", { level }) : list !== null ? t(LIST_LABEL[list]) : t(LABEL[type]),
		accessibilityState: { selected: !!active }
	} satisfies AccessibilityProps

	const pressable = (
		<PressableOpacity
			rippleColor="transparent"
			className={BUTTON_CLASS}
			onPress={onPress}
			hitSlop={5}
			{...(hasMenu ? HIDDEN_FROM_SCREEN_READERS : accessibility)}
		>
			<FontAwesome6
				name={type !== "list" ? ICON[type] : list !== null ? LIST_ICON[list] : "list"}
				size={ICON_SIZE}
				color={active ? (textPrimary.color as string) : (textForeground.color as string)}
			/>
			{level !== null && (
				<View className="flex-row items-center justify-center absolute rounded-full size-4 -mt-4 -mr-4 overflow-hidden bg-background-secondary border border-border">
					<Text className="text-foreground text-xs">{level}</Text>
				</View>
			)}
		</PressableOpacity>
	)

	// On Android the menu makes only its direct child open it for TalkBack, and a gesture-handler button drops that click.
	// So a plain view carries the name when there is a menu, and the pressable itself when there is none.
	return (
		<Menu
			type="dropdown"
			disabled={!hasMenu}
			buttons={menuButtons}
		>
			{hasMenu ? (
				<View
					className="bg-transparent"
					accessible={true}
					{...accessibility}
				>
					{pressable}
				</View>
			) : (
				pressable
			)}
		</Menu>
	)
}

// Compact horizontal strip rendered inside the navigation header's title slot
// while the user is typing in a rich-text note. Scrolls horizontally as a
// safety net on narrow phones — the natural width (~250pt) fits inside the
// iOS title slot (~300pt usable) on every modern iPhone without scrolling.
export const RichTextHeaderToolbar = ({ dispatch }: { dispatch: (event: TextEditorEvents) => void }) => {
	return (
		<View className="items-center flex-row justify-center bg-transparent flex-1 w-full">
			<CrossGlassContainerView className={cn("h-11 overflow-hidden w-[85%]", Platform.OS === "android" && "h-10")}>
				<GestureHandlerScrollView
					horizontal={true}
					showsHorizontalScrollIndicator={false}
					showsVerticalScrollIndicator={false}
					className="flex-1"
					contentContainerClassName="flex-row items-center px-2"
				>
					{BUTTON_TYPES.map(type => (
						<Button
							key={type}
							type={type}
							dispatch={dispatch}
						/>
					))}
				</GestureHandlerScrollView>
			</CrossGlassContainerView>
		</View>
	)
}

export default RichTextHeaderToolbar
