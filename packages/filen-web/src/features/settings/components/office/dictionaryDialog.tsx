import { useEffect, useState, useSyncExternalStore } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { BookXIcon, XIcon } from "lucide-react"
import { userDictionary } from "@/features/spellcheck/lib/userDictionary"
import { ListFilterInput } from "@/components/listFilterInput"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty"
import { LoadingState } from "@/components/loadingState"
import { log } from "@/lib/log"
import { compareIds } from "@filen/shared"
import { useVirtualList } from "@/lib/virtualList"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"

const COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" })

// "Apple" and "apple" are both kept and tie under the collator: the word itself decides between them.
function compareWords(a: string, b: string): number {
	return COLLATOR.compare(a, b) || compareIds(a, b)
}

function subscribeWords(listener: () => void): () => void {
	return userDictionary.subscribe(listener)
}

function currentWords(): readonly string[] {
	return userDictionary.words()
}

function subscribeLoaded(listener: () => void): () => void {
	return userDictionary.subscribeLoaded(listener)
}

function currentLoaded(): boolean {
	return userDictionary.isLoaded
}

// The words the user added to the spelling dictionary (.filen/office/user-dictionary.v1.json), each removable. Read
// when the dialog first opens; a removal shows at once and is uploaded on its own (the toast tells a failed one).
export function DictionaryDialog({
	open,
	online,
	onOpenChange
}: {
	open: boolean
	online: boolean
	onOpenChange: (open: boolean) => void
}) {
	const { t } = useTranslation("settings")
	const words = useSyncExternalStore(subscribeWords, currentWords, currentWords)
	const loaded = useSyncExternalStore(subscribeLoaded, currentLoaded, currentLoaded)
	const [failed, setFailed] = useState(false)
	const [query, setQuery] = useState("")
	const [wasOpen, setWasOpen] = useState(open)

	// Opening reads again: an earlier failure is not this read's.
	if (open !== wasOpen) {
		setWasOpen(open)

		if (open) {
			setFailed(false)
		}
	}

	// A failed read is retried by the store on its own, so what it holds decides.
	const status = loaded ? "ready" : failed ? "failed" : "loading"

	useEffect(() => {
		if (!open) {
			return
		}

		let live = true

		userDictionary.load().catch((error: unknown) => {
			log.warn("spellcheck", "user dictionary not loaded", { error })

			if (live) setFailed(true)
		})

		return () => {
			live = false
		}
	}, [open])

	const needle = query.trim().toLocaleLowerCase()
	const shown = (needle === "" ? [...words] : words.filter(word => word.toLocaleLowerCase().includes(needle))).sort(compareWords)

	function remove(word: string): void {
		userDictionary.remove(word).catch((error: unknown) => {
			log.warn("spellcheck", "user dictionary not saved", { error })
			toast.error(t("settingsDocumentsSaveFailed"))
		})
	}

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
		>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>{t("settingsOfficeDictionary")}</DialogTitle>
					<DialogDescription>
						{status === "ready"
							? t("settingsOfficeDictionaryCount", { count: words.length })
							: t("settingsOfficeDictionaryDescription")}
					</DialogDescription>
				</DialogHeader>
				{status === "loading" ? (
					<LoadingState
						size="md"
						className="h-80"
					/>
				) : status === "failed" ? (
					<Empty className="h-80">
						<EmptyHeader>
							<EmptyDescription>{t("settingsOfficeDictionaryLoadFailed")}</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : (
					<div className="flex flex-col gap-3">
						{words.length > 0 ? (
							<ListFilterInput
								value={query}
								onChange={setQuery}
								placeholder={t("settingsOfficeDictionaryFilter")}
								ariaLabel={t("settingsOfficeDictionaryFilter")}
							/>
						) : null}
						{shown.length === 0 ? (
							<Empty className="h-80">
								<EmptyHeader>
									<EmptyMedia>
										<BookXIcon />
									</EmptyMedia>
									<EmptyDescription>
										{words.length === 0 ? t("settingsOfficeDictionaryEmpty") : t("settingsOfficeDictionaryNoMatch")}
									</EmptyDescription>
								</EmptyHeader>
							</Empty>
						) : (
							<DictionaryWords
								words={shown}
								online={online}
								onRemove={remove}
							/>
						)}
					</div>
				)}
			</DialogContent>
		</Dialog>
	)
}

const ROW_HEIGHT = 40
const OVERSCAN = 10

// The custom dictionary's words as a window over fixed-height rows: a dictionary of thousands draws what is in view.
function DictionaryWords({ words, online, onRemove }: { words: readonly string[]; online: boolean; onRemove: (word: string) => void }) {
	const { t } = useTranslation("settings")
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	const list = useVirtualList({
		count: words.length,
		getScrollElement: () => scrollElement,
		estimateSize: () => ROW_HEIGHT,
		overscan: OVERSCAN,
		getItemKey: index => words[index] ?? index
	})

	return (
		<div
			ref={setScrollElement}
			className="h-80 scrollbar-gutter-stable overflow-y-auto"
		>
			<ul
				className="relative w-full"
				style={{ height: list.totalSize }}
			>
				{list.virtualItems.map(row => {
					const word = words[row.index]

					if (word === undefined) {
						return null
					}

					return (
						<li
							key={row.key}
							className="absolute top-0 left-0 flex w-full items-center justify-between gap-2 pr-1 pl-3"
							style={{ height: ROW_HEIGHT, transform: `translateY(${String(row.start)}px)` }}
						>
							<span className="min-w-0 truncate text-sm select-text">{word}</span>
							<TooltipIconButton
								disabled={!online}
								label={t("settingsOfficeDictionaryRemove", { word })}
								onClick={() => {
									onRemove(word)
								}}
							>
								<XIcon />
							</TooltipIconButton>
						</li>
					)
				})}
			</ul>
		</div>
	)
}
