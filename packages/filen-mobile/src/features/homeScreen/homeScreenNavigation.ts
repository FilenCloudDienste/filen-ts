import useAppStore from "@/stores/useApp.store"

// Resolves to whether `navigate` (skipped when already there) led to a pathname `matches` accepts in time.
export function reachPathname(matches: (pathname: string) => boolean, navigate: () => void, timeoutMs: number): Promise<boolean> {
	if (matches(useAppStore.getState().pathname)) {
		return Promise.resolve(true)
	}

	return new Promise(resolve => {
		const finish = (reached: boolean) => {
			unsubscribe()
			clearTimeout(timeout)
			resolve(reached)
		}

		const unsubscribe = useAppStore.subscribe(state => {
			if (matches(state.pathname)) {
				finish(true)
			}
		})

		const timeout = setTimeout(() => finish(false), timeoutMs)

		navigate()
	})
}
