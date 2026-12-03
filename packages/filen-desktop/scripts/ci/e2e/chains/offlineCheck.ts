import { randomBytes } from "node:crypto"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { errorMessage, fail } from "../../support.ts"
import { awaitCloud } from "../awaitCloud.ts"
import { fileLockLog, outputMark, outputSince } from "../driveLock.ts"
import {
	appPids,
	createSampler,
	describeSample,
	LIVE_OFFLINE_MS,
	offlineBlockFor,
	relaunchThrough,
	type Sample,
	type Sampler,
	seconds,
	startThrough
} from "../offlineBlock.ts"
import type { Chain } from "./common.ts"
import { allOffline, converged, convergeTiming, recover, releaseSentAgain, runListingDrop } from "./offlineListing.ts"

// P11: N offline and back, with its own processes cut off (offlineBlock.ts) and everything else on the runner online.
//   live drop      with N running and every pair converged: an edit takes its pair offline within 30 s, stays out of
//                  the cloud, the sync status never asks for attention; once the block is lifted every pair is back
//                  online (none offline or in error) within 60 s, and the edit uploads and every pair converges (none waiting, no lastError)
//   offline start  N launched under the block: every pair offline (none in error), no attention; once lifted, every
//                  pair is back online within 60 s (the engine wakes on reconnect instead of its next periodic pass)
//                  and converged
//   listing drop   N launched to a relist while the harness holds drive-write: every pair waits for the cloud; the
//                  block takes every pair offline (none in error, none still waiting) within 30 s; the lock released,
//                  then the block lifted, every pair online within 60 s and converged (offlineListing.ts)
// Converged means within 60 s of N's latest drive-write after the lift, 120 s of the lift at least: other clients'
// holds of the lock can chain before N's grant, up to the lock's cap (offlineListing.ts convergeTiming). N runs through
// the block's wrapper (Linux, macOS) for this check only and is started plainly again after it. The time each sub-step
// took to converge is reported (info). When the live drop cut N off while it held drive-write and its release failed,
// the release must be sent again once back online (offlineListing.ts releaseSentAgain).

// A launch's own start and first passes before every pair can have tried the network.
const START_OFFLINE_MS = 90_000

export interface OfflineCheckOptions {
	pairs: readonly { name: string; id: string; localRoot: string }[]
	// The pair the offline edit goes into, and its cloud directory.
	editPair: string
	editCloudDir: string
	pin: string
}

// What N's engine last said about each pair that is not idle in `sample` (`output`: the chain's app output since the
// block went in): its last line naming the pair, and how long before `at` it came. Tells a pair that never tried
// again (its last line the pre-lift backoff) from one still waiting on another client's drive-write (lock polls) or
// one whose pass keeps failing.
export function stallNote(sample: Pick<Sample, "phases" | "at">, pairs: readonly { name: string; id: string }[], output: string): string {
	const lines = output.split("\n")

	return sample.phases
		.split(", ")
		.filter(phase => !/:idle$/.test(phase))
		.map(phase => {
			const name = phase.slice(0, phase.indexOf(":"))
			const pair = pairs.find(candidate => candidate.name === name)

			if (pair === undefined) {
				return `${name}: not one of this check's pairs`
			}

			const naming = new RegExp(String.raw`native: (\S+Z)\s.*\bsync pair ${pair.id}\b`)
			const last = lines
				.flatMap(line => {
					const match = naming.exec(line)

					return match === null ? [] : [{ at: Date.parse(match[1] ?? ""), line: line.trim() }]
				})
				.at(-1)

			return last === undefined
				? `${name} (pair ${pair.id}): no engine line names it since the block`
				: `${name} (pair ${pair.id}): last engine line ${seconds(last.at, sample.at)} before: ${last.line}`
		})
		.join(" | ")
}

// Fails when the sync status asked for attention since the sampler's reset; mounts asking is information.
function noSyncAttention(sampler: Sampler): string {
	const seen = sampler.attentionSeen()

	if (seen.some(rail => rail.includes("Sync, needs attention"))) {
		fail(`the rail asked for attention: ${seen.join(" | ")}`)
	}

	return seen.length === 0 ? "the rail stayed neutral" : `sync never asked for attention (the rail: ${seen.join(" | ")})`
}

export async function runOfflineCheck(chain: Chain, options: OfflineCheckOptions): Promise<void> {
	const { findings, target } = chain
	const block = offlineBlockFor(target)
	const sampler = createSampler(chain, new Set(options.pairs.map(pair => pair.id)))
	const pair = options.pairs.find(candidate => candidate.name === options.editPair) ?? fail(`no pair ${options.editPair}`)
	const inCloud = async (name: string) => (await chain.cloud.list(options.editCloudDir, false))?.some(item => item.path === name) === true
	// What the engine last said about each pair not converged, from the chain's app output since `mark`.
	const stalledSince = (mark: number) => (sample: Sample) => stallNote(sample, options.pairs, outputSince(chain.appOutput, mark))
	// Each sub-step's time from the lift to converged, reported whatever its outcome.
	const toConverged: { live: string | null; start: string | null } = { live: null, start: null }

	await findings.must("P11 the offline block prepared", () => block.prepare())

	try {
		if (block.via !== null) {
			await relaunchThrough(chain, "N-before-offline", block.via, options.pin)
		}

		await findings.check("P11 a live drop: an edit goes offline and waits; after the lift it uploads", async () => {
			const name = `offline-${randomBytes(4).toString("hex")}.txt`

			sampler.reset()

			// From settled pairs, so the drop meets no launch's first cloud listing (the listing drop's own sub-step).
			const before = outputMark(chain.appOutput)
			let last: Sample | null = null

			await awaitCloud({
				what: "every pair converged before the drop",
				via: { host: fileLockLog(chain.appOutput, before), timing: convergeTiming(Date.now()) },
				probe: async () => {
					last = await sampler.sample()

					return converged(last) ? last : null
				},
				describe: () => (last === null ? "" : `${describeSample(last)}; ${stalledSince(before)(last)}`)
			}).catch((error: unknown) => fail(`staging: ${errorMessage(error)}`))

			const mark = outputMark(chain.appOutput)
			let blockedAt: number

			try {
				await block.block(target, await appPids(chain))
				blockedAt = Date.now()
				writeFileSync(path.join(pair.localRoot, name), `${name}\n`)

				const offline = await sampler.watch(LIVE_OFFLINE_MS, current => current.phases.includes(`${pair.name}:offline`))

				if (offline.hit === null) {
					fail(`${pair.name} not offline within ${seconds(0, LIVE_OFFLINE_MS)} of the edit: ${describeSample(offline.last)}`)
				}

				if (await inCloud(name)) {
					fail(`${name} reached the cloud through the block`)
				}
			} finally {
				await block.lift()
			}

			const lifted = Date.now()

			// Back online clears the offline halt before the pass that uploads the edit has finished.
			toConverged.live = await recover(
				sampler,
				lifted,
				fileLockLog(chain.appOutput, mark),
				`${name} uploaded`,
				() => inCloud(name),
				stalledSince(mark)
			)
			await releaseSentAgain(chain, "P11 a live drop", mark, blockedAt, lifted)

			return `offline, ${name} queued; back online, uploaded and converged after the lift; ${noSyncAttention(sampler)}`
		})

		await findings.check(
			"P11 a launch while offline: every pair offline, none in error; online within 60 s of the lift, then converged",
			async () => {
				sampler.reset()
				await chain.quit("N-before-offline-start")

				const mark = outputMark(chain.appOutput)

				try {
					await block.block(target, [])
					await startThrough(chain, block.via, options.pin)

					const offline = await sampler.watch(START_OFFLINE_MS, current => allOffline(current) || current.errors > 0)

					if (offline.hit === null || offline.hit.errors > 0) {
						fail(`not every pair offline (or one in error) within 90 s of the launch: ${describeSample(offline.last)}`)
					}
				} finally {
					await block.lift()
				}

				toConverged.start = await recover(
					sampler,
					Date.now(),
					fileLockLog(chain.appOutput, mark),
					"",
					() => Promise.resolve(true),
					stalledSince(mark)
				)

				return `every pair offline, none in error; back online and converged after the lift; ${noSyncAttention(sampler)}`
			}
		)

		await runListingDrop(chain, block, sampler, options.pin)
	} finally {
		findings.info("P11 live drop: time from the lift to converged", toConverged.live ?? "never")
		findings.info("P11 launch while offline: time from the lift to converged", toConverged.start ?? "never")
		findings.info("P11 the block lifted in the end", await block.lift().catch(errorMessage))
		findings.info("P11 halts and lastError texts", sampler.errorsSeen().join(" | ") || "none")

		// The chain goes on with N as it starts it (the wrapper's drive is out of the harness's reach).
		if (block.via !== null || chain.renderer === null) {
			await relaunchThrough(chain, "N-after-offline", null, options.pin)
		}
	}
}
