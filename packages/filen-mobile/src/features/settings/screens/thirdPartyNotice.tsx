import { Fragment } from "react"
import { Platform } from "react-native"
import { useLocalSearchParams } from "expo-router"
import { useTranslation } from "react-i18next"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import Header from "@/components/ui/header"
import { ScreenBody } from "@/components/ui/safeAreaView"
import View, { GestureHandlerScrollView } from "@/components/ui/view"
import Text from "@/components/ui/text"
import ListEmpty from "@/components/ui/listEmpty"
import { PressableScale } from "@/components/ui/pressables"
import useOpenExternalLink from "@/hooks/useOpenExternalLink"
import { findThirdPartyNotice, noticeRepositoryLink, thirdPartyLicenseTexts } from "@/features/settings/thirdPartyNotices"
import logger from "@/lib/logger"

/**
 * One package's notice: its copyright line(s) and the verbatim license terms.
 *
 * The terms are shared across every package using the same license — that deduplication is what keeps
 * the payload to something shippable — so what makes this notice specific is the copyright above it.
 */
export const ThirdPartyNotice = () => {
	const { t } = useTranslation()
	const openExternalLink = useOpenExternalLink("settings")
	const bgBackgroundSecondary = useResolveClassNames("bg-background-secondary")

	// Pushed inside the Third party notices stack rather than presented as its own modal, so the native back
	// arrow is the correct affordance — a close button here would dismiss the whole sheet and lose the
	// user's place in the list.
	const headerProps = {
		shadowVisible: false,
		transparent: Platform.OS === "ios",
		backVisible: true,
		backgroundColor: Platform.select({
			ios: undefined,
			default: bgBackgroundSecondary.backgroundColor as string
		})
	}

	const { name, version } = useLocalSearchParams<{
		name?: string
		version?: string
	}>()

	const notice = name !== undefined ? findThirdPartyNotice(name, version ?? "") : null
	const texts = notice ? thirdPartyLicenseTexts(notice) : []
	const repositoryLink = notice ? noticeRepositoryLink(notice.repository) : null

	if (!notice) {
		return (
			<Fragment>
				<Header
					title={t("third_party_notices")}
					{...headerProps}
				/>
				<ScreenBody>
					<ListEmpty
						icon="warning-outline"
						title={t("third_party_notice_missing")}
					/>
				</ScreenBody>
			</Fragment>
		)
	}

	return (
		<Fragment>
			<Header
				title={notice.name}
				{...headerProps}
			/>
			<ScreenBody>
				<GestureHandlerScrollView
					contentContainerClassName="px-4 pb-40 gap-4"
					contentInsetAdjustmentBehavior="automatic"
				>
					<View className="bg-transparent gap-1">
						<Text className="text-muted-foreground text-sm leading-5">
							{notice.version ? `${notice.version} · ${notice.license}` : notice.license}
						</Text>
						{repositoryLink !== null ? (
							<PressableScale
								className="self-start"
								hitSlop={10}
								rippleColor="transparent"
								onPress={() => {
									openExternalLink(repositoryLink).catch(err => {
										logger.error("settings", "failed to open a package repository", {
											error: err
										})
									})
								}}
							>
								<Text className="text-primary text-sm leading-5">{repositoryLink}</Text>
							</PressableScale>
						) : notice.repository ? (
							<Text className="text-muted-foreground text-sm leading-5">{notice.repository}</Text>
						) : null}
					</View>
					{notice.copyright.length > 0 ? (
						<View className="bg-transparent gap-1">
							{notice.copyright.map(line => (
								<Text
									key={line}
									className="text-foreground text-sm leading-5"
								>
									{line}
								</Text>
							))}
						</View>
					) : null}
					{texts.length > 0 ? (
						texts.map(text => (
							<Text
								key={text}
								className="text-muted-foreground text-xs leading-5"
							>
								{text}
							</Text>
						))
					) : (
						// Honest about the gap rather than showing another package's copyright.
						<Text className="text-muted-foreground text-sm leading-5">{t("third_party_notice_no_license_text")}</Text>
					)}
				</GestureHandlerScrollView>
			</ScreenBody>
		</Fragment>
	)
}

export default ThirdPartyNotice
