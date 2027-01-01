import { Text as RNText, type TextProps } from "react-native"

/**
 * A text with others nested in it, and each of those: they flow and wrap as one. React Native's own Text, which knows
 * when it is inside another; ui/text is the bare native view, which does not. Use that one everywhere else, it is
 * cheaper.
 */
const FlowText = (props: TextProps) => {
	return <RNText {...props} />
}

export default FlowText
