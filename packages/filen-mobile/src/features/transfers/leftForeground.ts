// The abort reason of transfers stopped because the app left the foreground, which the user did not ask for.
export const LEFT_FOREGROUND = new Error("The app left the foreground")

export function stoppedByLeaving(signal: AbortSignal): boolean {
	return signal.aborted && signal.reason === LEFT_FOREGROUND
}
