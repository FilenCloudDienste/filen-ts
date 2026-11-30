import { AppState } from "react-native"
import {
	Reachability as SharedReachability,
	type ReachabilityHost,
	type ReachabilityProbe as SharedReachabilityProbe
} from "@filen/shared/reachability"
import connectionTrust from "@/lib/connectionTrust"
import logger from "@/lib/logger"
import useSocketStore from "@/stores/useSocket.store"

export type { ProbeOutcome } from "@filen/shared/reachability"

export type ReachabilityProbe = SharedReachabilityProbe<AbortSignal>

// Active is the foreground; the SDK closes its socket in the background. Every read happens at start(), not at import.
const mobileHost: ReachabilityHost<AbortSignal> = {
	isActive: () => AppState.currentState === "active",
	onActiveChange: listener => {
		const subscription = AppState.addEventListener("change", nextAppState => {
			listener(nextAppState === "active")
		})

		return () => {
			subscription.remove()
		}
	},
	isSocketConnected: () => useSocketStore.getState().state === "connected",
	onSocketConnectedChange: listener =>
		useSocketStore.subscribe(state => {
			listener(state.state === "connected")
		}),
	trust: connectionTrust,
	logger,
	createAbortController: () => new AbortController(),
	wantsIdleRecheck: () => true,
	onIdleRecheckChange: () => () => undefined,
	recheckWhileInactive: () => true
}

/** The shared reachability core on the app state, the socket store and the app's connection trust. */
export class Reachability extends SharedReachability<AbortSignal> {
	public constructor() {
		super(mobileHost)
	}
}

const reachability = new Reachability()

export default reachability
