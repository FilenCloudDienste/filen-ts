import { useState, useRef, useEffect, useId } from "react"
import { InputAccessoryView, Keyboard, Platform, Pressable, TextInput, type TextInputInstance } from "react-native"
import { useTranslation } from "react-i18next"
import View from "@/components/ui/view"
import Text from "@/components/ui/text"
import auth from "@/lib/auth"
import { cn } from "@filen/shared"

// The state behind a picker with a Custom option: a stored value off the presets shows as Custom, and the last custom
// value is remembered while the screen is open, so picking Custom again restores it.
export function useCustomChoice(stored: number | undefined, isPreset: (value: number) => boolean) {
	// Custom picked with no value of its own yet.
	const [opened, setOpened] = useState(false)
	const [remembered, setRemembered] = useState<number | undefined>(undefined)
	// Bumped to focus the field.
	const [focusRequest, setFocusRequest] = useState(0)
	const storedCustom = stored !== undefined && !isPreset(stored) ? stored : undefined
	const custom = storedCustom ?? remembered

	return {
		custom,
		active: storedCustom !== undefined || opened,
		focusRequest,
		// A preset was picked.
		close: (): void => {
			setOpened(false)

			if (storedCustom !== undefined) {
				setRemembered(storedCustom)
			}
		},
		// Custom was picked: the remembered value to apply, or undefined when the field takes focus instead.
		open: (): number | undefined => {
			setOpened(true)

			if (custom !== undefined && custom !== stored) {
				return custom
			}

			setFocusRequest(prev => prev + 1)

			return undefined
		},
		// The field committed a valid value. An off-list one keeps the field open while it is saved, so it never flickers
		// back to a preset; a listed one closes it.
		committed: (value: number): void => {
			if (isPreset(value)) {
				setOpened(false)

				return
			}

			setRemembered(value)
		},
		// The field was left without a valid value.
		left: (): void => {
			if (storedCustom === undefined) {
				setOpened(false)
			}
		}
	}
}

// The inline field a Custom choice reveals. A value is committed when the field loses focus (return or Done, a tap
// outside, the keyboard closing, or the screen closing), never per keystroke; an empty or invalid entry reverts.
export function CustomNumberField({
	label,
	unitFor,
	shown,
	placeholder,
	keyboardType,
	focusRequest,
	parse,
	onValue,
	onLeave
}: {
	label: string
	// The unit after the field, for the value it shows (undefined while it holds none).
	unitFor: (value: number | undefined) => string
	// What the field shows while nothing is typed.
	shown: string
	placeholder: string
	keyboardType: "number-pad" | "decimal-pad"
	focusRequest: number
	parse: (text: string) => number | undefined
	onValue: (value: number) => void
	onLeave: () => void
}) {
	// null while the field shows `shown`.
	const [draft, setDraft] = useState<string | null>(null)
	const inputRef = useRef<TextInputInstance>(null)
	// What is typed and not yet committed, and the latest onValue, for a commit when the screen closes first.
	const pendingRef = useRef<string | null>(null)
	const onValueRef = useRef(onValue)
	const accessoryId = useId()
	const { t } = useTranslation()

	useEffect(() => {
		onValueRef.current = onValue
	})

	useEffect(() => {
		if (focusRequest > 0) {
			inputRef.current?.focus()
		}
	}, [focusRequest])

	useEffect(() => {
		// Android keeps the field focused when the back key closes the keyboard.
		const subscription = Keyboard.addListener("keyboardDidHide", () => {
			if (inputRef.current?.isFocused()) {
				inputRef.current.blur()
			}
		})

		return () => {
			subscription.remove()

			const pending = pendingRef.current

			pendingRef.current = null

			// A logout that closes the screen wipes the stored settings; a late commit must not write them back.
			if (pending === null || !auth.isSessionActive()) {
				return
			}

			const parsed = parse(pending)

			if (parsed !== undefined) {
				onValueRef.current(parsed)
			}
		}
	}, [parse])

	const commit = (): void => {
		const parsed = draft === null ? undefined : parse(draft)

		pendingRef.current = null

		setDraft(null)

		if (parsed === undefined) {
			onLeave()

			return
		}

		onValue(parsed)
	}

	return (
		<View className="bg-transparent flex-row items-center gap-2">
			<TextInput
				ref={inputRef}
				className="text-foreground text-base leading-5 bg-background-secondary rounded-xl px-3 py-2 w-24 text-right"
				placeholderTextColorClassName="accent-muted-foreground"
				value={draft ?? shown}
				placeholder={placeholder}
				keyboardType={keyboardType}
				returnKeyType="done"
				// The iOS number and decimal pads have no return key: a Done bar above them commits instead.
				inputAccessoryViewID={Platform.OS === "ios" ? accessoryId : undefined}
				autoCorrect={false}
				autoComplete="off"
				importantForAutofill="no"
				accessibilityLabel={label}
				onChangeText={text => {
					pendingRef.current = text

					setDraft(text)
				}}
				onBlur={commit}
			/>
			<Text className="text-sm text-muted-foreground">{unitFor(parse(draft ?? shown))}</Text>
			{Platform.OS === "ios" ? (
				<InputAccessoryView nativeID={accessoryId}>
					<View className="bg-background-secondary flex-row justify-end border-t border-separator px-4">
						{/* Core Pressable: the accessory is hosted outside the app's gesture-handler root, where RNGH
						pressables never fire. */}
						<Pressable
							className="py-3 pl-4"
							accessibilityRole="button"
							onPress={() => {
								inputRef.current?.blur()
							}}
						>
							{({ pressed }) => (
								<Text className={cn("text-blue-500 font-semibold", pressed && "opacity-50")}>{t("transfer_field_done")}</Text>
							)}
						</Pressable>
					</View>
				</InputAccessoryView>
			) : null}
		</View>
	)
}
