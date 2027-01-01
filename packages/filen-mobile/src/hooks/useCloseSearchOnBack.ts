import { useCallback, useRef, useState } from "react"
import { BackHandler, Keyboard, Platform } from "react-native"
import { useFocusEffect } from "expo-router"
import { type SearchBarCommands } from "react-native-screens"

/**
 * Android's back button closes a header search instead of leaving the screen with it open.
 *
 * The native search bar registers for this itself, but on the back dispatcher, which a press never reaches with the
 * predictive back gesture off: React Native's activity takes it first.
 */
export function useCloseSearchOnBack(hasSearch: boolean) {
	const searchRef = useRef<SearchBarCommands>(null)
	const [open, setOpen] = useState<boolean>(false)
	const active = hasSearch && open && Platform.OS === "android"

	useFocusEffect(
		useCallback(() => {
			if (!active) {
				return
			}

			const back = BackHandler.addEventListener("hardwareBackPress", () => {
				searchRef.current?.cancelSearch()

				return true
			})
			// The press that hides the keyboard leaves the field focused, and the next one would only take that focus.
			const keyboard = Keyboard.addListener("keyboardDidHide", () => {
				searchRef.current?.blur()
			})

			return () => {
				back.remove()
				keyboard.remove()
			}
		}, [active])
	)

	return {
		searchRef,
		onOpen: () => setOpen(true),
		onClose: () => setOpen(false)
	}
}
