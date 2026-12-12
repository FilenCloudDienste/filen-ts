import { type } from "arktype"
import { DESKTOP_SYNC_PROBLEMS_KEPT } from "@filen/shared/desktop"
import { CHANNELS, type SyncCall, syncChannel } from "../../shared/channels.ts"
import {
	countSchema,
	ignoreTextSchema,
	passTokenSchema,
	planIdSchema,
	planListSchema,
	preparationIdSchema,
	relPathArgSchema,
	requestIdSchema,
	resolutionSchema,
	sdkUuidSchema,
	surveyListSchema,
	syncModeSchema
} from "../../shared/nativeProtocol.ts"
import { type CheckedCall, checkedCalls, type IpcMain, pageOf, registerCalls } from "../pages.ts"
import type { SyncService } from "./service.ts"
import { infoNoticeSchema, noticeSchema, pairNameSchema } from "./store.ts"

// DesktopSyncPair.id: the engine's id, or the stand-in of a pair the engine does not hold (mirror.ts shellPairId).
const pairIdSchema = type(/^(?:0|[1-9]\d{0,19}|(?:legacy|remote):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)
// A page shows at most this many entries at once.
const limitSchema = type("1 <= number.integer <= 200")
// Problems are read whole for Copy: as many as the engine gives in one read, so all of one revision.
const problemsLimitSchema = type.number.divisibleBy(1).atLeast(1).atMost(DESKTOP_SYNC_PROBLEMS_KEPT)
// localRoot.ts createRootTokens: 128 bits as hex.
export const rootIdSchema = type(/^[0-9a-f]{32}$/)
const nameSchema = pairNameSchema.narrow(name => name.trim().length > 0)
const newPairSchema = type({
	localRootId: rootIdSchema,
	remoteRoot: sdkUuidSchema,
	mode: syncModeSchema,
	name: nameSchema,
	"+": "reject"
})

const call = checkedCalls<SyncService>("sync")

const one = type([pairIdSchema])

const CALLS: Record<SyncCall, CheckedCall<SyncService>> = {
	overview: call(type([]), service => service.overview()),
	activity: call(type([pairIdSchema, limitSchema]), (service, _page, [pairId, limit]) => service.activity(pairId, limit)),
	chooseLocalDirectory: call(type([]), service => service.chooseLocalDirectory()),
	preparePair: call(type([requestIdSchema, newPairSchema]), (service, page, [requestId, pair]) =>
		service.preparePair(page, requestId, pair)
	),
	cancelPrepare: call(type([requestIdSchema]), (service, page, [requestId]) => {
		service.cancelPrepare(page, requestId)
	}),
	preparationPage: call(type([preparationIdSchema, surveyListSchema, countSchema, limitSchema]), (service, page, args) =>
		service.preparationPage(page, ...args)
	),
	releasePreparation: call(type([preparationIdSchema]), (service, page, [preparationId]) => {
		service.releasePreparation(page, preparationId)
	}),
	confirmPair: call(type([preparationIdSchema]), (service, page, [preparationId]) => service.confirmPair(page, preparationId)),
	startPair: call(one, (service, _page, [pairId]) => service.startPair(pairId)),
	removePair: call(one, (service, _page, [pairId]) => service.removePair(pairId)),
	replaceRemoteRoot: call(type([pairIdSchema, sdkUuidSchema]), (service, _page, [pairId, remoteRoot]) =>
		service.replaceRemoteRoot(pairId, remoteRoot)
	),
	pausePair: call(one, (service, _page, [pairId]) => service.pausePair(pairId)),
	resumePair: call(one, (service, _page, [pairId]) => service.resumePair(pairId)),
	setMode: call(type([pairIdSchema, syncModeSchema, type("'propagate' | 'adoptDestination' | null")]), (service, _page, args) =>
		service.setMode(...args)
	),
	renamePair: call(type([pairIdSchema, nameSchema]), (service, _page, [pairId, name]) => service.renamePair(pairId, name)),
	syncNow: call(one, (service, _page, [pairId]) => service.syncNow(pairId)),
	plan: call(one, (service, page, [pairId]) => service.plan(page, pairId)),
	planPage: call(type([planIdSchema, planListSchema, countSchema, limitSchema]), (service, _page, args) => service.planPage(...args)),
	releasePlan: call(type([planIdSchema]), (service, _page, [planId]) => service.releasePlan(planId)),
	conflicts: call(type([pairIdSchema, countSchema, limitSchema]), (service, _page, args) => service.conflicts(...args)),
	resolveConflict: call(type([pairIdSchema, relPathArgSchema, resolutionSchema]), (service, _page, args) =>
		service.resolveConflict(...args)
	),
	resolveConflicts: call(type([pairIdSchema, resolutionSchema, countSchema]), (service, _page, args) =>
		service.resolveConflicts(...args)
	),
	heldDeletions: call(one, (service, _page, [pairId]) => service.heldDeletions(pairId)),
	approveDeletions: call(type([pairIdSchema, passTokenSchema]), (service, _page, args) => service.approveDeletions(...args)),
	restoreDeletions: call(type([pairIdSchema, passTokenSchema]), (service, _page, args) => service.restoreDeletions(...args)),
	retryPath: call(type([pairIdSchema, relPathArgSchema]), (service, _page, args) => service.retryPath(...args)),
	retryAll: call(one, (service, _page, [pairId]) => service.retryAll(pairId)),
	problems: call(type([pairIdSchema, countSchema, problemsLimitSchema]), (service, _page, args) => service.problems(...args)),
	unsyncablePaths: call(type([pairIdSchema, countSchema, limitSchema]), (service, _page, args) => service.unsyncablePaths(...args)),
	skippedSymlinks: call(type([pairIdSchema, countSchema, limitSchema]), (service, _page, args) => service.skippedSymlinks(...args)),
	ignoredPaths: call(type([pairIdSchema, countSchema, limitSchema]), (service, _page, args) => service.ignoredPaths(...args)),
	userIgnore: call(type([]), service => service.userIgnore()),
	setUserIgnore: call(type([ignoreTextSchema]), (service, _page, [text]) => service.setUserIgnore(text)),
	reveal: call(type([pairIdSchema, type("'root' | 'bin'")]), (service, _page, args) => service.reveal(...args)),
	dismissNotice: call(type([pairIdSchema, noticeSchema]), (service, _page, args) => service.dismissNotice(...args)),
	holdAction: call(type([pairIdSchema, type("'retry' | 'startAnyway'")]), (service, _page, args) => service.holdAction(...args)),
	dismissInfo: call(type([pairIdSchema, infoNoticeSchema]), (service, _page, args) => service.dismissInfo(...args)),
	dismissImportNote: call(type([]), service => service.dismissImportNote()),
	retryHost: call(type([]), service => {
		service.retryHost()
	})
}

const subscribeSchema = type("boolean")

// Every sync request answers the app's own top-level document only, with arguments checked before the service sees
// them. Local paths are never among them: a root travels as the id chooseLocalDirectory issued.
export function registerSyncIpc(ipc: IpcMain, service: SyncService, trusted: (senderUrl: string | undefined) => boolean): void {
	registerCalls(ipc, CALLS, syncChannel, service, trusted)

	ipc.on(CHANNELS.syncSubscribe, (event, on) => {
		const valid = subscribeSchema(on)

		if (trusted(event.senderFrame?.url) && !(valid instanceof type.errors)) {
			service.subscribe(pageOf(event.sender), valid)
		}
	})
}
