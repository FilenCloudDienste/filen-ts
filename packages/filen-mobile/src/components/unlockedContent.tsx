import View from "@/components/ui/view"
import useAppStore from "@/stores/useApp.store"

/**
 * The app's content under the app lock. The lock only covers it: Android's screen readers would go on reading and
 * pressing what is underneath. On iOS the lock has a window of its own, which VoiceOver stays in.
 *
 * Takes its content as children, so a lock or unlock renders none of it again.
 */
const UnlockedContent = ({ children }: { children: React.ReactNode }) => {
	// null (signed out, or not published yet) is not locked.
	const locked = useAppStore(state => state.biometricUnlocked === false)

	return (
		<View
			className="flex-1 bg-background"
			importantForAccessibility={locked ? "no-hide-descendants" : "auto"}
		>
			{children}
		</View>
	)
}

export default UnlockedContent
