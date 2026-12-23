import { NativeText } from "react-native-boost/runtime"
import { withUniwind } from "uniwind"
import { Platform, type TextProps } from "react-native"
import { cn } from "@filen/shared"

const UniwindText = withUniwind(NativeText) as React.FC<TextProps>

export const Text = (props: TextProps) => {
	return (
		<UniwindText
			{...props}
			// The defaults react-native's Text sets in JS and the bare host component lacks: on iOS VoiceOver
			// skips text that isn't accessible, and truncated text is clipped without an ellipsis.
			accessible={props.accessible ?? (Platform.OS === "ios" ? true : undefined)}
			ellipsizeMode={props.ellipsizeMode ?? "tail"}
			className={cn("text-foreground", props.className)}
		/>
	)
}

export default Text
