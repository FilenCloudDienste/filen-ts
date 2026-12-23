import Alert from "@blazejkustra/react-native-alert"
import { Semaphore } from "@filen/shared"
import { Platform, type AlertButton } from "react-native"

export type AlertPromptResult =
	| {
			cancelled: true
	  }
	| {
			cancelled: false
	  }

export type AlertPromptOptions = {
	title?: string
	message?: string
	cancellable?: boolean
	okText?: string
	cancelText?: string
	destructive?: boolean
}

export type InfoPromptOptions = {
	title?: string
	message?: string
	cancellable?: boolean
	okText?: string
	destructive?: boolean
	// See ThreeButtonPromptOptions.gate.
	gate?: PromptGate
}

// Which button the user chose in a three-button alert (primary affirmative / destructive / cancel).
export type ThreeButtonPromptResult = "primary" | "destructive" | "cancel"

export type ThreeButtonPromptOptions = {
	title?: string
	message?: string
	primaryText: string
	destructiveText: string
	cancelText?: string
	cancellable?: boolean
	// A condition the alert shows under only (an alert that must not draw over the biometric lock waits for
	// the unlock). Waited for without holding the prompts queue, so the lock's own PIN prompt is never stuck
	// behind it, and checked again once the alert's turn comes, as the app can lock while it waits.
	gate?: PromptGate
}

export type ChoicePromptOptions<T extends string> = {
	title: string
	message?: string
	// Most affirmative first, three at most: Android shows no more buttons.
	choices: readonly {
		value: T
		text: string
		destructive?: boolean
	}[]
	// A cancel button where there is room for one; on Android three choices leave none, and a dismiss cancels.
	cancelText?: string
	// See ThreeButtonPromptOptions.gate.
	gate?: PromptGate
}

export type PromptGate = {
	isOpen: () => boolean
	whenOpen: () => Promise<void>
}

export type InputPromptResult =
	| {
			cancelled: true
	  }
	| {
			cancelled: false
			value: string
	  }

export type InputPromptOptions = {
	title?: string
	message?: string
	inputType?: "plain-text" | "secure-text"
	defaultValue?: string
	cancellable?: boolean
	okText?: string
	cancelText?: string
	destructive?: boolean
	/**
	 * Field semantics for the keyboard. A plain-text prompt otherwise capitalizes the first letter,
	 * which is right for the names these prompts mostly collect and wrong for an address — so an
	 * address says so, and gets the address keyboard on both platforms into the bargain. A count asks
	 * for the digit pad.
	 */
	keyboardType?: "default" | "email-address" | "number-pad"
}

// Serializes native dialogs (one at a time) so concurrent callers do not stack alerts.
const promptsMutex = new Semaphore(1)

// Takes the prompts queue for an alert, with its gate open. The queue is never held while the gate is
// closed: waiting for the gate first, and letting the queue go again if it closed meanwhile.
async function acquireOpen(gate: PromptGate | undefined): Promise<void> {
	for (;;) {
		if (gate !== undefined && !gate.isOpen()) {
			await gate.whenOpen()
		}

		await promptsMutex.acquire()

		if (gate === undefined || gate.isOpen()) {
			return
		}

		promptsMutex.release()
	}
}

// Shows one alert in its turn in the prompts queue, holding the queue until the alert resolves.
async function presentPrompt<T>(gate: PromptGate | undefined, show: (resolve: (value: T) => void) => void): Promise<T> {
	await acquireOpen(gate)

	try {
		return await new Promise<T>(show)
	} finally {
		promptsMutex.release()
	}
}

// A dismiss (tap-outside / back) cancels, unless the alert is not cancellable.
function dismissOptions(cancellable: boolean | undefined, onCancel: () => void): { cancelable: boolean; onDismiss: () => void } {
	const cancelable = cancellable ?? true

	return {
		cancelable,
		onDismiss: () => {
			if (cancelable) {
				onCancel()
			}
		}
	}
}

const prompts = {
	async alert(options?: AlertPromptOptions): Promise<AlertPromptResult> {
		return await presentPrompt<AlertPromptResult>(undefined, resolve => {
			Alert.alert(
				options?.title ?? "Title",
				options?.message,
				[
					{
						text: options?.cancelText ?? "Cancel",
						style: "cancel",
						onPress: () => {
							resolve({
								cancelled: true
							})
						}
					},
					{
						text: options?.okText ?? "OK",
						style: options?.destructive ? "destructive" : "default",
						onPress: () => {
							resolve({
								cancelled: false
							})
						}
					}
				],
				dismissOptions(options?.cancellable, () => {
					resolve({
						cancelled: true
					})
				})
			)
		})
	},

	// Three-button alert: a primary (affirmative) action, a destructive action, and cancel.
	// Serialized through the same mutex as alert(). Button ORDER is platform-specific: Android maps
	// buttons by position to neutral(0)/negative(1)/positive(2), so the affirmative goes last to sit
	// on the right; iOS floats the cancel-style button to the bottom regardless and styles destructive
	// red, so the affirmative goes first. A dismiss (tap-outside / back) resolves to "cancel".
	async confirm3(options: ThreeButtonPromptOptions): Promise<ThreeButtonPromptResult> {
		return await presentPrompt<ThreeButtonPromptResult>(options.gate, resolve => {
			const primaryButton = {
				text: options.primaryText,
				style: "default" as const,
				onPress: () => {
					resolve("primary")
				}
			}

			const destructiveButton = {
				text: options.destructiveText,
				style: "destructive" as const,
				onPress: () => {
					resolve("destructive")
				}
			}

			const cancelButton = {
				text: options.cancelText ?? "Cancel",
				style: "cancel" as const,
				onPress: () => {
					resolve("cancel")
				}
			}

			Alert.alert(
				options.title ?? "Title",
				options.message,
				Platform.OS === "android"
					? [cancelButton, destructiveButton, primaryButton]
					: [primaryButton, destructiveButton, cancelButton],
				dismissOptions(options.cancellable, () => {
					resolve("cancel")
				})
			)
		})
	},

	// An alert of up to three choices: the one made, or null for a cancel or a dismiss (tap-outside / back, Android).
	// Button order as in confirm3.
	async choose<T extends string>(options: ChoicePromptOptions<T>): Promise<T | null> {
		return await presentPrompt<T | null>(options.gate, resolve => {
			const buttons: AlertButton[] = options.choices.map(({ value, text, destructive }) => ({
				text,
				style: destructive ? "destructive" : "default",
				onPress: () => {
					resolve(value)
				}
			}))

			if (options.cancelText !== undefined && (Platform.OS !== "android" || buttons.length < 3)) {
				buttons.push({
					text: options.cancelText,
					style: "cancel",
					onPress: () => {
						resolve(null)
					}
				})
			}

			Alert.alert(
				options.title,
				options.message,
				Platform.OS === "android" ? buttons.reverse() : buttons,
				dismissOptions(true, () => {
					resolve(null)
				})
			)
		})
	},

	async info(options?: InfoPromptOptions): Promise<void> {
		await presentPrompt<void>(options?.gate, resolve => {
			Alert.alert(
				options?.title ?? "Title",
				options?.message,
				[
					{
						text: options?.okText ?? "OK",
						style: options?.destructive ? "destructive" : "default",
						onPress: () => {
							resolve()
						}
					}
				],
				{
					cancelable: options?.cancellable ?? true,
					onDismiss: () => {
						resolve()
					}
				}
			)
		})
	},

	async input(options?: InputPromptOptions): Promise<InputPromptResult> {
		return await presentPrompt<InputPromptResult>(undefined, resolve => {
			Alert.prompt(
				options?.title ?? "Title",
				options?.message,
				[
					{
						text: options?.cancelText ?? "Cancel",
						style: "cancel",
						onPress: () => {
							resolve({
								cancelled: true
							})
						}
					},
					{
						text: options?.okText ?? "OK",
						style: options?.destructive ? "destructive" : "default",
						onPress: (
							value?:
								| string
								| {
										login: string
										password: string
								  }
						) => {
							// Only login-password prompts hand back an object, and none is ever requested.
							resolve({
								cancelled: false,
								value: typeof value === "string" ? value : ""
							})
						}
					}
				],
				options?.inputType ?? "plain-text",
				options?.defaultValue,
				options?.keyboardType,
				dismissOptions(options?.cancellable, () => {
					resolve({
						cancelled: true
					})
				})
			)
		})
	}
}

export default prompts
