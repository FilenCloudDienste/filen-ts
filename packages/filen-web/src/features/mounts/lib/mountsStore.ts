import { useEffect, useState } from "react"
import { create } from "zustand"
import { replaceEqualDeep } from "@tanstack/react-query"
import type {
	DesktopDrive,
	DesktopMounts,
	DesktopMountsOverview,
	DesktopMountsStats,
	DesktopServe,
	DesktopServeProtocol,
	DesktopSyncHostState
} from "@filen/shared/desktop"
import { desktopBridge } from "@/lib/desktop"
import { log } from "@/lib/log"
import { aggregateMountsState, type MountsAggregate } from "@/features/mounts/lib/mountsStatus.logic"

interface MountsState {
	// The shell's latest overview; null until it answered, and always in a browser.
	overview: DesktopMountsOverview | null
}

// This page's mirror of the shell's mounts overview, structurally shared push to push like the sync store's, so a
// selector on the drive re-renders nothing while a server's state changes.
export const useMountsStore = create<MountsState>(() => ({ overview: null }))

function apply(overview: DesktopMountsOverview): void {
	useMountsStore.setState(state => ({ overview: replaceEqualDeep(state.overview, overview) }))
}

let loaded = false

// Starts following the shell's overview, once per page. Listening is what keeps the shell forwarding it.
export function loadMounts(): void {
	const mounts = desktopBridge()?.mounts

	if (mounts === undefined || loaded) {
		return
	}

	loaded = true
	mounts.onOverview(apply)

	// onOverview calls back right away only with an overview the preload already holds.
	mounts.overview().then(
		overview => {
			if (useMountsStore.getState().overview === null) {
				apply(overview)
			}
		},
		(error: unknown) => {
			log.warn("mounts", "overview could not be read", error)
		}
	)
}

// The bridge's mounts namespace. The Mounts section renders only with the bridge (its route redirects otherwise).
export function mountsApi(): DesktopMounts {
	const mounts = desktopBridge()?.mounts

	if (mounts === undefined) {
		throw new Error("Mounts need the desktop app")
	}

	return mounts
}

// Before a sign-out: true to go on. Outside the desktop app there is nothing to ask. A failed ask goes on, since the
// shell keeps a cache with pending uploads on sign-out either way.
export async function confirmMountsSignOut(): Promise<boolean> {
	const mounts = desktopBridge()?.mounts

	if (mounts === undefined) {
		return true
	}

	try {
		return await mounts.confirmSignOut()
	} catch (error) {
		log.warn("mounts", "sign-out confirm failed", error)

		return true
	}
}

export function useMountsHost(): DesktopSyncHostState | null {
	return useMountsStore(state => state.overview?.host ?? null)
}

export function useMountsDrive(): DesktopDrive | null {
	return useMountsStore(state => state.overview?.drive ?? null)
}

export function useMountsServe(protocol: DesktopServeProtocol): DesktopServe | null {
	return useMountsStore(state => state.overview?.serves.find(serve => serve.protocol === protocol) ?? null)
}

export function useMountsAggregate(): MountsAggregate | null {
	return useMountsStore(state => aggregateMountsState(state.overview))
}

function refreshCacheUsage(): void {
	mountsApi().refreshCacheUsage()
}

// For what shows the cache's size: the shell measures it when this mounts, when the window gains focus and once its host
// runs, and answers with the overview (it bounds how often).
export function useRefreshCacheUsage(): void {
	const running = useMountsStore(state => state.overview?.host.state === "running")

	useEffect(() => {
		if (!running) {
			return
		}

		refreshCacheUsage()
		window.addEventListener("focus", refreshCacheUsage)

		return () => {
			window.removeEventListener("focus", refreshCacheUsage)
		}
	}, [running])
}

// How long an answer that would name the cache's size waits for its first measurement.
export const CACHE_USAGE_WAIT_MS = 2000

// The overview for a one-off answer: asks for a measurement as the pages above do, and waits for it only while no size is
// known. null until the shell's first overview.
export async function overviewWithCacheUsage(): Promise<DesktopMountsOverview | null> {
	const { overview } = useMountsStore.getState()

	if (overview?.host.state !== "running") {
		return overview
	}

	if (overview.cache.usedBytes !== null) {
		refreshCacheUsage()

		return overview
	}

	await new Promise<void>(resolve => {
		const timer = setTimeout(done, CACHE_USAGE_WAIT_MS)
		const unsubscribe = useMountsStore.subscribe(state => {
			if (state.overview?.cache.usedBytes !== null) {
				done()
			}
		})

		function done(): void {
			clearTimeout(timer)
			unsubscribe()
			resolve()
		}

		refreshCacheUsage()
	})

	return useMountsStore.getState().overview
}

// The drive's live transfers, followed only while `active` and the caller is mounted: the shell polls them only
// while some page listens.
export function useMountsStats(active: boolean): DesktopMountsStats | null {
	const [stats, setStats] = useState<DesktopMountsStats | null>(null)

	useEffect(() => {
		if (!active) {
			return
		}

		const mounts = mountsApi()
		let pushed = false
		let live = true
		const unsubscribe = mounts.onStats(next => {
			pushed = true
			setStats(next)
		})

		mounts.stats().then(
			first => {
				if (live && !pushed) {
					setStats(first)
				}
			},
			(error: unknown) => {
				log.warn("mounts", "stats could not be read", error)
			}
		)

		return () => {
			live = false
			unsubscribe()
		}
	}, [active])

	return active ? stats : null
}
