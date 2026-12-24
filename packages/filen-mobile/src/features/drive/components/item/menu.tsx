import MenuComponent from "@/components/ui/menu"
import type { DriveItem } from "@/types"
import { type StyleProp, type ViewStyle } from "react-native"
import type { DrivePath } from "@/hooks/useDrivePath"
import { useTranslation } from "react-i18next"
import { createMenuButtons } from "@/features/drive/components/item/menuActions"
import useDriveClipboardStore from "@/features/drive/store/useDriveClipboard.store"
import { offersPasteInto } from "@/features/drive/components/clipboardMenu"
import { useLinkOwned } from "@/features/drive/hooks/useLinkSaveable"
import { linkSaveTarget } from "@/features/drive/linkedSave"
import { type ContentVerdict } from "@filen/shared"

type MenuProps = {
	item: DriveItem
	children: React.ReactNode
	type: React.ComponentPropsWithoutRef<typeof MenuComponent>["type"]
	className?: string
	isAnchoredToRight?: boolean
	onOpenMenu?: () => void
	onCloseMenu?: () => void
	drivePath: DrivePath
	isStoredOffline: boolean
	disabled?: boolean
	style?: StyleProp<ViewStyle>
	// Set by the preview (gallery) header so destructive actions close the preview on success.
	isPreview?: boolean
	// Set by the preview header while its page is the no-preview one (createMenuButtons).
	isNoPreviewPage?: boolean
	previewBackground?: boolean
	isSelected?: boolean
	// The file's content verdict as its row holds it (useFileKindVerdict); the store's at render when absent.
	verdict?: ContentVerdict | null
}

const MenuInner = ({
	item,
	children,
	type,
	className,
	isAnchoredToRight,
	onOpenMenu,
	onCloseMenu,
	drivePath,
	isStoredOffline,
	disabled,
	style,
	isPreview,
	isNoPreviewPage,
	previewBackground,
	isSelected,
	verdict,
	linkSaveable,
	linkOwned
}: MenuProps & { linkSaveable?: boolean; linkOwned?: boolean }) => {
	const { t } = useTranslation()
	// Only rows offering "Paste into" re-render when the clipboard changes.
	const followsClipboard = !disabled && offersPasteInto(drivePath, item)
	const clipboard = useDriveClipboardStore(state => (followsClipboard ? state.entry : null))
	const menuButtons = disabled
		? []
		: createMenuButtons({
				item,
				drivePath,
				isStoredOffline,
				isPreview,
				isNoPreviewPage,
				clipboard,
				linkSaveable,
				linkOwned,
				isSelected,
				verdict,
				t
			})

	return (
		<MenuComponent
			className={className}
			type={type}
			isAnchoredToRight={isAnchoredToRight}
			buttons={menuButtons}
			title={item.data.decryptedMeta?.name}
			onCloseMenu={onCloseMenu}
			onOpenMenu={onOpenMenu}
			disabled={disabled}
			style={style}
			previewBackground={previewBackground}
		>
			{children}
		</MenuComponent>
	)
}

// Only link views ask whose the link is, so rows elsewhere pay for no query observer.
const LinkedMenu = (props: MenuProps) => {
	const linkOwned = useLinkOwned(props.disabled ? null : linkSaveTarget(props.drivePath, props.item))

	return (
		<MenuInner
			{...props}
			linkSaveable={linkOwned === false}
			linkOwned={linkOwned}
		/>
	)
}

const Menu = (props: MenuProps) => {
	return props.drivePath.type === "linked" ? <LinkedMenu {...props} /> : <MenuInner {...props} />
}

export default Menu
