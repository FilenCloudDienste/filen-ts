import "react-native-reanimated"

import StyleProvider from "@/providers/style.provider"
import { useState, Fragment } from "react"
import { Stack } from "expo-router"
import { getFocusedRouteNameFromRoute } from "expo-router/react-navigation"
import { tabLabelKey } from "@/components/shell/tabs"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import View from "@/components/ui/view"
import Text from "@/components/ui/text"
import Button from "@/components/ui/button"
import { t } from "@/lib/i18n"
import setup from "@/lib/setup"
import { run } from "@filen/shared"
import { useIsAuthed } from "@/lib/auth"
import { queryClient } from "@/queries/client"
import { QueryClientProvider } from "@tanstack/react-query"
import * as SplashScreen from "expo-splash-screen"
import { NotifierWrapper } from "react-native-notifier"
import { GestureHandlerRootView } from "react-native-gesture-handler"
import { KeyboardProvider } from "react-native-keyboard-controller"
import { PressablesConfig } from "pressto"
import haptics from "@/lib/haptics"
import FullScreenLoadingModal from "@/components/ui/fullScreenLoadingModal"
import NotesSync from "@/features/notes/components/sync"
import NotesOfflineSync from "@/features/notes/components/offlineSync"
import ChatsSync from "@/features/chats/components/sync"
import ActionSheetProvider from "@/providers/actionSheet.provider"
import Socket from "@/components/shell/socket"
import Pathname from "@/components/pathname"
import { Platform } from "react-native"
import useEffectOnce from "@/hooks/useEffectOnce"
import Http from "@/components/http"
import CameraUploadSync from "@/features/cameraUpload/sync"
import OfflineSync from "@/features/offline/sync"
import IncomingShareHandler from "@/features/incomingShare/incomingShareHandler"
import HomeScreenShortcutHandler from "@/features/homeScreen/components/homeScreenShortcutHandler"
import FloatingBar from "@/components/floatingBar"
import PassedOverNotice from "@/features/audio/components/passedOverNotice"
import ForegroundService from "@/features/transfers/components/foregroundService"
import TransferLifecycle from "@/features/transfers/components/transferLifecycle"
import Biometric from "@/components/biometric"
import UnlockedContent from "@/components/unlockedContent"
import PrivacyScreen from "@/components/privacyScreen"
import AccountReminders from "@/components/accountReminders"
import OfflineBanner from "@/components/offlineBanner"
import logger from "@/lib/logger"

SplashScreen.setOptions({
	duration: 400,
	fade: true
})

SplashScreen.preventAutoHideAsync().catch(e => logger.warn("layout", "SplashScreen.preventAutoHideAsync failed", { error: e }))

// Routes presented as a sheet with the shared modal options; register and drivePreview carry their own.
const MODAL_SCREEN_NAMES = [
	"transfers",
	"offline",
	"driveItemInfo",
	"changeDirectoryColor",
	"trash",
	"recents",
	"favorites",
	"sharedIn",
	"sharedOut",
	"links",
	"driveSelect",
	"contacts",
	"cameraUpload",
	"fileVersions",
	"noteHistory",
	"noteParticipants",
	"chatParticipants",
	"noteTags",
	"cameraUploadErrors",
	"incomingShare",
	"publicLink",
	"linkedDir",
	"linkedFile",
	"playlists",
	"selectPlaylists",
	"account",
	"security",
	"fileProvider",
	"offlineSettings",
	"offlineSyncErrors",
	"advanced",
	"appearance",
	"events",
	"eventInfo",
	"logViewer",
	"thirdPartyNotices",
	"developer"
] as const

const RootLayout = () => {
	const bgBackground = useResolveClassNames("bg-background")
	const bgBackgroundSecondary = useResolveClassNames("bg-background-secondary")
	const [isSetupDone, setIsSetupDone] = useState<boolean>(false)
	const [setupFailed, setSetupFailed] = useState<boolean>(false)
	const isAuthed = useIsAuthed()

	const modalOptions = {
		presentation: Platform.OS === "ios" ? "pageSheet" : "modal",
		animation: "slide_from_bottom",
		contentStyle: {
			backgroundColor: bgBackgroundSecondary.backgroundColor
		}
	} satisfies React.ComponentProps<typeof Stack.Screen>["options"]

	const runSetup = async () => {
		const result = await run(async () => {
			setIsSetupDone(false)
			setSetupFailed(false)

			await setup.setup()
		})

		if (!result.success) {
			logger.error("layout", "Setup pipeline failed", { error: result.error })

			setIsSetupDone(false)
			// Surface the failure with a retry path instead of rendering null forever.
			// The native splash MUST be hidden here too — otherwise it stays frozen on top
			// of the error UI, leaving the app permanently stuck behind the splash.
			setSetupFailed(true)

			SplashScreen.hideAsync().catch(e => logger.warn("layout", "SplashScreen.hideAsync failed after setup error", { error: e }))

			return
		}

		setSetupFailed(false)
		setIsSetupDone(true)

		setTimeout(() => {
			SplashScreen.hideAsync().catch(e => logger.warn("layout", "SplashScreen.hideAsync failed after setup", { error: e }))
		}, 1)
	}

	useEffectOnce(() => {
		runSetup()
	})

	if (setupFailed) {
		return (
			<View
				className="flex-1 items-center justify-center gap-4 bg-background p-8"
				style={{
					backgroundColor: bgBackground.backgroundColor
				}}
			>
				<Text className="text-center text-lg font-semibold leading-6">{t("setup_failed_title")}</Text>
				<Text className="text-center text-base text-muted-foreground leading-5">{t("setup_failed_description")}</Text>
				<Button onPress={runSetup}>{t("try_again")}</Button>
			</View>
		)
	}

	if (!isSetupDone) {
		return null
	}

	return (
		<StyleProvider>
			<KeyboardProvider>
				<GestureHandlerRootView
					style={{
						flex: 1,
						backgroundColor: bgBackground.backgroundColor
					}}
				>
					<PressablesConfig
						globalHandlers={{
							// Synchronous read of the cached preference (lib/haptics) — deliberately NOT
							// useSecureStore here, which would re-render the whole app tree on every toggle.
							onPress: () => {
								haptics.selection()
							}
						}}
					>
						<NotifierWrapper useRNScreensOverlay={true}>
							<QueryClientProvider client={queryClient}>
								{/* Outside ActionSheetProvider: on Android its sheet is a later sibling of everything inside
								  * the provider and would cover the lock. Before it, so the lock state is published ahead
								  * of every consumer's effects; the overlay's z-index paints it on top. */}
								{isAuthed && <Biometric />}
								<ActionSheetProvider>
									<UnlockedContent>
										{/* Offline banner for the UNAUTHED surface (login / register / public link) —
										  * self-gates on !isAuthed; authed users get the floating-bar offline slot
										  * instead. Without it, the isOnline-gated "sign in" / "register" buttons
										  * are silent, unexplained no-ops while offline (see offlineBanner.tsx). */}
										<OfflineBanner />
										{/* App-switcher/background privacy cover (app-wide React FullWindowOverlay — see PrivacyScreen). */}
										<PrivacyScreen />
										{isAuthed && <AccountReminders />}
										<Stack
											screenOptions={{
												headerShown: false,
												contentStyle: {
													backgroundColor: bgBackground.backgroundColor
												}
											}}
										>
											<Stack.Screen
												name="tabs"
												options={({ route }) => {
													// Root-stack pushes (a chat, a note) take their back label from this title; unset, it is the raw route name.
													const labelKey = tabLabelKey(getFocusedRouteNameFromRoute(route))

													return labelKey ? { title: t(labelKey) } : {}
												}}
											/>
											{MODAL_SCREEN_NAMES.map(name => (
												<Stack.Screen
													key={name}
													name={name}
													options={modalOptions}
												/>
											))}
											<Stack.Screen
												name="register"
												options={{
													...modalOptions,
													contentStyle: {
														...modalOptions.contentStyle,
														backgroundColor: bgBackground.backgroundColor
													}
												}}
											/>
											<Stack.Screen
												name="drivePreview"
												options={{
													presentation: "transparentModal",
													animation: "slide_from_bottom",
													contentStyle: {
														backgroundColor: "transparent"
													}
												}}
											/>
										</Stack>
										{/* Before everything that reads the stored pathname in a mount effect: after an Android
										  * Activity relaunch the store still holds the previous root's. */}
										<Pathname />
										{Platform.OS === "android" && <HomeScreenShortcutHandler />}
										{isAuthed && (
											<Fragment>
												<FloatingBar />
												<PassedOverNotice />
												<Socket />
												<Http />
												<NotesSync />
												<NotesOfflineSync />
												<ChatsSync />
												<CameraUploadSync />
												<OfflineSync />
												<IncomingShareHandler />
												<ForegroundService />
												<TransferLifecycle />
											</Fragment>
										)}
										<FullScreenLoadingModal />
									</UnlockedContent>
								</ActionSheetProvider>
							</QueryClientProvider>
						</NotifierWrapper>
					</PressablesConfig>
				</GestureHandlerRootView>
			</KeyboardProvider>
		</StyleProvider>
	)
}

export default RootLayout
