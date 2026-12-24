import { ScreenBody } from "@/components/ui/safeAreaView"
import { Group, type Button } from "@/components/ui/settingsGroup"
import { SettingsScrollView } from "@/components/ui/settingsScrollView"
import { Fragment, useState } from "react"
import { useLocalSearchParams } from "expo-router"
import { goBackIfPossible } from "@/lib/router"
import { COUNTRIES } from "@filen/shared"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import SettingsHeader from "@/components/ui/settingsHeader"
import { type fetchData, accountQueryPatch, markAccountStale } from "@/queries/useAccount.query"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import { inputPrompt } from "@/lib/promptFlow"
import alerts from "@/lib/alerts"
import auth from "@/lib/auth"
import { deserializeRouteParam } from "@/lib/serializer"
import DismissStack from "@/components/dismissStack"
import { actionSheet } from "@/providers/actionSheet.provider"
import { useTranslation } from "react-i18next"
import useIsOnline from "@/hooks/useIsOnline"
import useUnsavedChangesGuard from "@/hooks/useUnsavedChangesGuard"
import logger from "@/lib/logger"

type PersonalInfo = Awaited<ReturnType<typeof fetchData>>["personal"]

type StringFieldKey = "firstName" | "lastName" | "companyName" | "vatId" | "street" | "streetNumber" | "city" | "postalCode"

// An unset field and an empty one are the same.
function isPersonalModified(personal: PersonalInfo, saved: PersonalInfo): boolean {
	return (Object.keys(personal) as (keyof PersonalInfo)[]).some(key => (personal[key] ?? "") !== (saved[key] ?? ""))
}

function Personal() {
	const { personal: personalSerialized } = useLocalSearchParams<{
		personal?: string
	}>()
	const { t } = useTranslation()
	const textBlue500 = useResolveClassNames("text-blue-500")
	const [personal, setPersonal] = useState<PersonalInfo | null>(deserializeRouteParam<PersonalInfo>(personalSerialized))
	const [saved, setSaved] = useState<PersonalInfo | null>(personal)
	const modified = personal !== null && saved !== null && isPersonalModified(personal, saved)
	const isOnline = useIsOnline()

	const save = async (): Promise<boolean> => {
		if (!personal) {
			return false
		}

		const result = await runWithLoading(async () => {
			const { authedSdkClient } = await auth.getSdkClients()

			await authedSdkClient.updatePersonalInfo(personal)
		})

		if (!result.success) {
			logger.error("settings", "updatePersonalInfo failed", { error: result.error })
			alerts.error(result.error)

			return false
		}

		// The Account screen seeds this route from the cache; stale fields would be resent on the next save.
		accountQueryPatch({ personal })
		setSaved(personal)

		// The server stores its own normalized VAT ID; the next mount reads it.
		if (typeof personal.vatId === "string") {
			markAccountStale()
		}

		return true
	}

	useUnsavedChangesGuard({
		dirty: modified,
		message: t("unsaved_changes_leave_message"),
		canSave: isOnline,
		save,
		clear: () => setSaved(personal),
		logTag: "settings"
	})

	if (!personal) {
		return <DismissStack />
	}

	const personalData = personal

	const makeFieldButton = ({ field, title, message }: { field: StringFieldKey; title: string; message: string }): Button => {
		return {
			title,
			subTitle: personalData[field] ?? t("not_set"),
			subTitleNumberOfLines: 1,
			onPress: async () => {
				const value = await inputPrompt(
					{
						title,
						message,
						cancelText: t("cancel"),
						okText: t("save"),
						defaultValue: personalData[field] ?? undefined
					},
					{ tag: "settings", message: "personal info field prompt failed", context: { field } },
					// Emptying a field clears it.
					{ trim: true, allowEmpty: true }
				)

				if (value === null) {
					return
				}

				setPersonal(prev => {
					if (!prev) {
						return prev
					}

					// The server rejects "" and clears a field sent as undefined.
					return {
						...prev,
						[field]: value === "" ? undefined : value
					}
				})
			}
		}
	}

	return (
		<Fragment>
			<SettingsHeader
				title={t("personal_information")}
				icon="chevron-back-outline"
				onDismiss={goBackIfPossible}
				rightItems={() => {
					if (!modified || !isOnline) {
						return null
					}

					return [
						{
							type: "button",
							icon: {
								name: "checkmark",
								color: textBlue500.color,
								size: 20
							},
							props: {
								accessibilityLabel: t("save"),
								onPress: async () => {
									await save()
								}
							}
						}
					]
				}}
			/>
			<ScreenBody>
				<SettingsScrollView>
					<Group
						buttons={[
							makeFieldButton({
								field: "firstName",
								title: t("first_name"),
								message: t("enter_new_first_name")
							}),
							makeFieldButton({
								field: "lastName",
								title: t("last_name"),
								message: t("enter_new_last_name")
							}),
							makeFieldButton({
								field: "companyName",
								title: t("company_name"),
								message: t("enter_new_company_name")
							}),
							makeFieldButton({
								field: "vatId",
								title: t("vat_id"),
								message: t("enter_new_vat_id")
							}),
							makeFieldButton({
								field: "street",
								title: t("street"),
								message: t("enter_new_street")
							}),
							makeFieldButton({
								field: "streetNumber",
								title: t("street_number"),
								message: t("enter_new_street_number")
							}),
							makeFieldButton({
								field: "city",
								title: t("city"),
								message: t("enter_new_city")
							}),
							makeFieldButton({
								field: "postalCode",
								title: t("postal_code"),
								message: t("enter_new_postal_code")
							}),
							{
								title: t("country"),
								subTitle: personal.country ?? t("not_set"),
								subTitleNumberOfLines: 1,
								onPress: () => {
									actionSheet.show({
										buttons: COUNTRIES.map(country => ({
											title: country,
											onPress: () => {
												setPersonal(prev => {
													if (!prev) {
														return prev
													}

													return {
														...prev,
														country
													}
												})
											}
										}))
									})
								}
							}
						]}
					/>
				</SettingsScrollView>
			</ScreenBody>
		</Fragment>
	)
}

export default Personal
