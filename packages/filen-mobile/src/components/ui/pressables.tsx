import { type ViewProps } from "react-native"
import { withUniwind } from "uniwind"
import { PressableOpacity as PresstoPressableOpacity, PressableScale as PresstoPressableScale } from "pressto"
import { useLongPressGuard } from "@/components/ui/longPressMenuGuard"

const PressableOpacityUniwind = withUniwind(PresstoPressableOpacity)

const PressableScaleUniwind = withUniwind(PresstoPressableScale)

// Android draws the press ripple as the underlying RNGH button's own BACKGROUND, masked to that
// button's own box (RNGestureHandlerButtonViewManager.updateBackground). Two consequences wherever a
// pressable is a row or a grid cell rather than a plain control:
//
//   • An opaque child — a card, a thumbnail — hides the ripple completely. Pass `foreground` there and
//     it paints over the children instead. Android-only (iOS never reads it); pressto leaves it out of
//     its prop type although it does reach native through the prop spread, hence this widening.
//   • The ripple can never be wider than the pressable. That only matters where the whole row also
//     responds — a row wrapped in a long-press context menu — in which case the row's gutter moves
//     onto the pressable so the two agree. A row whose only affordances are its own tap target and a
//     trailing dropdown wants the opposite: the ripple already marks exactly what was pressed.
type AndroidRippleProps = {
	foreground?: boolean
}

// Also reaches native through the prop spread without being in pressto's prop type. Android-only.
type AndroidAccessibilityProps = Pick<ViewProps, "importantForAccessibility">

// PressableOpacity / PressableScale apply the long-press guard: inside a long-press context <Menu>, a
// press that opened (or was held long enough to open) the native menu does NOT also fire onPress (so a
// long-press does not also navigate/open the row — see longPressMenuGuard.ts). Outside a context menu
// the guard is a transparent passthrough.
export const PressableOpacity = ({
	onPress,
	onPressIn,
	onPressOut,
	...props
}: React.ComponentProps<typeof PressableOpacityUniwind> & AndroidRippleProps) => {
	const guarded = useLongPressGuard({ onPress, onPressIn, onPressOut })

	return (
		<PressableOpacityUniwind
			{...props}
			onPress={guarded.onPress}
			onPressIn={guarded.onPressIn}
			onPressOut={guarded.onPressOut}
		/>
	)
}

export const PressableScale = ({
	onPress,
	onPressIn,
	onPressOut,
	...props
}: React.ComponentProps<typeof PressableScaleUniwind> & AndroidRippleProps & AndroidAccessibilityProps) => {
	const guarded = useLongPressGuard({ onPress, onPressIn, onPressOut })

	return (
		<PressableScaleUniwind
			{...props}
			onPress={guarded.onPress}
			onPressIn={guarded.onPressIn}
			onPressOut={guarded.onPressOut}
		/>
	)
}
