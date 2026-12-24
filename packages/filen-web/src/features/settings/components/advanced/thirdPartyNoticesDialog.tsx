import { useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useQuery } from "@tanstack/react-query"
import { useVirtualList } from "@/lib/virtualList"
import type { DesktopApp } from "@filen/shared/desktop"
import { ArrowLeftIcon, PackageSearchIcon } from "lucide-react"
import {
	filterThirdPartyNotices,
	licenseTextsIn,
	thirdPartyNoticesPayload,
	withDesktopNotices,
	type ThirdPartyNotice,
	type ThirdPartyNoticesPayload
} from "@/features/settings/lib/thirdPartyNotices"
import { desktopBridge } from "@/lib/desktop"
import { log } from "@/lib/log"
import { noDiskPersister } from "@/queries/persist"
import { noticeLacksCopyright, noticeRepositoryHref } from "@/features/settings/components/advanced/thirdPartyNoticesDialog.logic"
import { ListFilterInput } from "@/components/listFilterInput"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty"

export interface ThirdPartyNoticesDialogProps {
	open: boolean
	onOpenChange: (open: boolean) => void
}

const ROW_HEIGHT = 52
const OVERSCAN = 10

// In the desktop app, the notices of what its shell adds to this build, merged in once the dialog first opens. Never
// persisted: the shell reads them from disk, which is cheaper than the query cache would be.
async function desktopNotices(app: DesktopApp): Promise<ThirdPartyNoticesPayload> {
	try {
		return withDesktopNotices(thirdPartyNoticesPayload(), await app.thirdPartyNotices())
	} catch (e) {
		log.error("settings.notices", "reading the desktop shell's notices failed", e)

		throw e
	}
}

// The web build's notices until the shell's arrive, and still them if reading those failed; in a browser, only them.
function useThirdPartyNotices(open: boolean): ThirdPartyNoticesPayload {
	const app = desktopBridge()?.app
	const { data } = useQuery({
		queryKey: ["settings", "thirdPartyNotices", "desktop"],
		queryFn: () => (app === undefined ? thirdPartyNoticesPayload() : desktopNotices(app)),
		networkMode: "always",
		persister: noDiskPersister,
		enabled: open && app !== undefined,
		staleTime: Infinity,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false
	})

	return data ?? thirdPartyNoticesPayload()
}

export function ThirdPartyNoticesDialog({ open, onOpenChange }: ThirdPartyNoticesDialogProps) {
	const { t } = useTranslation("settings")
	const [query, setQuery] = useState("")
	const [selected, setSelected] = useState<ThirdPartyNotice | null>(null)
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	// Where the list stood when a package was opened, which unmounts it; taken once, by the scroller Back mounts.
	const pendingScrollTop = useRef<number | null>(null)
	const payload = useThirdPartyNotices(open)
	// Memoized by hand: a useVirtualList option captures it, which holds it mutable across the hook call, so the compiler
	// would rebuild it, and the key function with it (laying out every row again), on every render.
	const notices = useMemo(() => filterThirdPartyNotices(payload.notices, query), [payload.notices, query])
	const repositoryHref = noticeRepositoryHref(selected?.repository ?? null)
	const list = useVirtualList({
		count: notices.length,
		getScrollElement: () => scrollElement,
		estimateSize: () => ROW_HEIGHT,
		overscan: OVERSCAN,
		getItemKey: index => {
			const notice = notices[index]

			return notice === undefined ? index : `${notice.ecosystem}:${notice.name}@${notice.version}`
		}
	})

	const scrollerRef = (element: HTMLDivElement | null) => {
		// Before the list attaches, which reads the offset as it does: the rows render where they stood.
		if (element !== null && pendingScrollTop.current !== null) {
			element.scrollTop = pendingScrollTop.current
			pendingScrollTop.current = null
		}

		setScrollElement(element)
	}

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
		>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>{selected === null ? t("settingsThirdPartyNoticesTitle") : selected.name}</DialogTitle>
					<DialogDescription>
						{selected === null
							? t("settingsNoticesCount", { count: notices.length })
							: `${selected.version} · ${selected.license}`}
					</DialogDescription>
				</DialogHeader>
				{selected === null ? (
					<div className="flex flex-col gap-3">
						<ListFilterInput
							value={query}
							onChange={setQuery}
							placeholder={t("settingsNoticesFilterPlaceholder")}
							ariaLabel={t("settingsNoticesFilterPlaceholder")}
						/>
						{notices.length === 0 ? (
							<Empty className="h-96">
								<EmptyHeader>
									<EmptyMedia>
										<PackageSearchIcon />
									</EmptyMedia>
									<EmptyDescription>{t("settingsNoticesEmpty")}</EmptyDescription>
								</EmptyHeader>
							</Empty>
						) : (
							<div
								ref={scrollerRef}
								className="h-96 scrollbar-gutter-stable overflow-y-auto"
							>
								<div
									className="relative w-full"
									style={{ height: list.totalSize }}
								>
									{list.virtualItems.map(virtualRow => {
										const notice = notices[virtualRow.index]

										if (!notice) {
											return null
										}

										return (
											<div
												key={virtualRow.key}
												className="absolute top-0 left-0 w-full"
												style={{ height: ROW_HEIGHT, transform: `translateY(${String(virtualRow.start)}px)` }}
											>
												<Button
													variant="ghost"
													className="h-12 w-full justify-start px-3"
													onClick={() => {
														pendingScrollTop.current = scrollElement?.scrollTop ?? null
														setSelected(notice)
													}}
												>
													<span className="flex min-w-0 flex-col items-start gap-0.5">
														<span className="w-full truncate text-sm">{notice.name}</span>
														<span className="w-full truncate text-xs font-normal text-muted-foreground">
															{notice.version} · {notice.license}
														</span>
													</span>
												</Button>
											</div>
										)
									})}
								</div>
							</div>
						)}
					</div>
				) : (
					<div className="flex flex-col gap-3">
						<Button
							variant="ghost"
							size="sm"
							className="self-start"
							onClick={() => {
								setSelected(null)
							}}
						>
							<ArrowLeftIcon />
							{t("settingsNoticesBack")}
						</Button>
						{selected.repository === null ? null : repositoryHref === null ? (
							<span className="truncate text-xs text-muted-foreground">{selected.repository}</span>
						) : (
							<a
								href={repositoryHref}
								target="_blank"
								rel="noopener noreferrer"
								className="truncate text-xs text-muted-foreground underline underline-offset-4"
							>
								{selected.repository}
							</a>
						)}
						{/* License prose is long-form text a user may want to copy, and the app body is select-none. */}
						<div className="flex h-96 scrollbar-gutter-stable flex-col gap-3 overflow-y-auto rounded-2xl bg-muted/40 p-3 text-xs select-text">
							{selected.copyright.map(line => (
								<p key={line}>{line}</p>
							))}
							{noticeLacksCopyright(selected) ? (
								<p className="text-muted-foreground">{t("settingsNoticesNoCopyrightLine")}</p>
							) : null}
							{licenseTextsIn(payload, selected).map(text => (
								<pre
									key={text}
									className="font-mono whitespace-pre-wrap"
								>
									{text}
								</pre>
							))}
							{selected.texts.length === 0 ? (
								<p className="text-muted-foreground">{t("settingsNoticesNoLicenseText")}</p>
							) : null}
						</div>
					</div>
				)}
			</DialogContent>
		</Dialog>
	)
}
