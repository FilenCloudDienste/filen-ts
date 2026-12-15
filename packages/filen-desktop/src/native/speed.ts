import type { JsClient, JsClientConfig } from "@filen/sdk-rs"
import type { DesktopClientSpeed, DesktopSpeed } from "@filen/shared/desktop"
import { FULL_CHUNK_BYTES, desktopWebTransferValues, uploadKbpsForSdk } from "@filen/shared/transferPresets"
import type { NativeSpeed } from "../shared/nativeProtocol.ts"

// The host's two clients' speed and files-at-once cap: each is built with its preset, limits and cap, and a change
// reaches the running clients through their setters, never a rebuild. Each client gets its card's full limits.

// The JsClientConfig fields a client's speed sets, every one present.
export type SpeedConfig = {
	[
		K in
			| "concurrency"
			| "rateLimitPerSec"
			| "fileIoMemoryBudget"
			| "uploadBandwidthKilobytesPerSec"
			| "downloadBandwidthKilobytesPerSec"
			| "maxConcurrentFiles"
	]-?: Exclude<JsClientConfig[K], undefined>
}

// `filesAtOnce`: the client's resolved cap, 0 for none.
export function speedConfig(speed: DesktopClientSpeed, filesAtOnce: number): SpeedConfig {
	const { chunks, concurrency, rateLimitPerSec } = desktopWebTransferValues(speed.preset, speed.customConcurrency)

	return {
		concurrency,
		rateLimitPerSec,
		fileIoMemoryBudget: BigInt(chunks * FULL_CHUNK_BYTES),
		// 0 is unlimited, at construction as in the setter.
		uploadBandwidthKilobytesPerSec: uploadKbpsForSdk(speed.uploadKbps),
		downloadBandwidthKilobytesPerSec: speed.downloadKbps,
		maxConcurrentFiles: filesAtOnce
	}
}

const SETTERS = [
	"setRequestRateLimit",
	"setBandwidthLimits",
	"setConcurrency",
	"setFileIoMemoryBudget",
	"setMaxConcurrentFiles"
] as const satisfies readonly (keyof JsClient)[]

export type SpeedClient = Pick<JsClient, (typeof SETTERS)[number]>

function hasSetters(client: object): client is SpeedClient {
	return SETTERS.every(name => typeof (client as Record<string, unknown>)[name] === "function")
}

function sameSpeed(a: DesktopClientSpeed, b: DesktopClientSpeed): boolean {
	return (
		a.preset === b.preset &&
		a.customConcurrency === b.customConcurrency &&
		a.uploadKbps === b.uploadKbps &&
		a.downloadKbps === b.downloadKbps
	)
}

export interface SpeedApplier {
	// Applies what changed since the last call (or construction) to the client it is for; never rejects.
	apply(next: NativeSpeed): Promise<void>
}

// `initial`: what the clients were built with. An addon that predates the setters keeps it until the next start,
// logged once.
export function createSpeedApplier(
	clients: { sync: object; transfers: object },
	initial: NativeSpeed,
	log: { warn(message: string): void }
): SpeedApplier {
	const applied: NativeSpeed = { speed: { ...initial.speed }, filesAtOnce: { ...initial.filesAtOnce } }
	let unsupportedLogged = false

	async function applyTo(name: keyof DesktopSpeed, next: NativeSpeed): Promise<void> {
		const client = clients[name]

		if (!hasSetters(client)) {
			if (!unsupportedLogged) {
				unsupportedLogged = true
				log.warn("the addon has no speed setters: speed changes apply at the next start")
			}

			return
		}

		const speed = next.speed[name]
		const filesAtOnce = next.filesAtOnce[name]
		const calls: Promise<void>[] = []

		if (!sameSpeed(applied.speed[name], speed)) {
			const config = speedConfig(speed, filesAtOnce)

			calls.push(
				client.setConcurrency(config.concurrency),
				client.setRequestRateLimit(config.rateLimitPerSec),
				client.setFileIoMemoryBudget(config.fileIoMemoryBudget),
				client.setBandwidthLimits(config.uploadBandwidthKilobytesPerSec, config.downloadBandwidthKilobytesPerSec)
			)
		}

		if (applied.filesAtOnce[name] !== filesAtOnce) {
			calls.push(client.setMaxConcurrentFiles(filesAtOnce))
		}

		applied.speed[name] = speed
		applied.filesAtOnce[name] = filesAtOnce

		for (const result of await Promise.allSettled(calls)) {
			if (result.status === "rejected") {
				const reason: unknown = result.reason

				log.warn(`${name} speed not applied: ${reason instanceof Error ? reason.message : String(reason)}`)
			}
		}
	}

	return {
		apply: async next => {
			await Promise.all(
				(["sync", "transfers"] as const)
					.filter(
						name => !sameSpeed(applied.speed[name], next.speed[name]) || applied.filesAtOnce[name] !== next.filesAtOnce[name]
					)
					.map(name => applyTo(name, next))
			)
		}
	}
}
