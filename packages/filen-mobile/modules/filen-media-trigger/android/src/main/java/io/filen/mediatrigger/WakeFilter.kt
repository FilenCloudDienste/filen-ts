package io.filen.mediatrigger

import android.Manifest
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.MediaStore
import android.util.Log

/**
 * Decides, without booting the app, whether a background run would skip, so a wake that cannot upload
 * anything costs a MediaStore query instead of a cold JS start and a slice of Android's background-time
 * quota (shared with the 3-hourly scheduled run).
 *
 * Every check mirrors a gate in cameraUpload.sync() and must never be stricter than it, or photos would
 * wait for the scheduled run that the JS gate would have let through. Anything this cannot answer with
 * certainty wakes the app: an extra wake costs a little battery, a wrongly skipped one costs a photo.
 */
object WakeFilter {
	private const val TAG = "FilenMediaTrigger"

	// Why a run would skip (skipReason).
	const val NO_PERMISSIONS = "noPermissions"
	const val LOW_POWER = "lowPower"
	// Off power under camera upload's "Only while charging" setting (not Android's NOT_CHARGING, which means
	// plugged in but held; that counts as on power).
	const val OFF_POWER = "offPower"
	const val NOTHING_NEW = "nothingNew"

	// cameraUpload.sync() requires accessPrivileges "all" (hasAllNeededMediaPermissions). expo-media-library
	// reports "all" when every media permission it requests is granted (MediaLibraryModule.getManifestPermissions):
	// from Android 13 the READ_MEDIA_* permissions the manifest declares, which are photo and video
	// (granularPermissions in app.config.ts); before it READ_EXTERNAL_STORAGE; plus ACCESS_MEDIA_LOCATION on
	// both when the manifest declares it. "Allow limited access" (Android 14+) grants only
	// READ_MEDIA_VISUAL_USER_SELECTED, which camera upload treats as none. The pre-13 list leaves out
	// WRITE_EXTERNAL_STORAGE, which expo also requests there: a looser check only costs a wake.
	private val MEDIA_PERMISSIONS: List<String> =
		if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
			listOf(
				Manifest.permission.READ_MEDIA_IMAGES,
				Manifest.permission.READ_MEDIA_VIDEO,
				Manifest.permission.ACCESS_MEDIA_LOCATION
			)
		} else {
			listOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.ACCESS_MEDIA_LOCATION)
		}

	/**
	 * Why the run would skip, or null to run it. Never throws: anything unexpected runs it.
	 *
	 * @param minGeneration with [checkForNewPhotos], photos at or below it count as nothing new even above
	 * the watermark: a run that started there already had them to upload.
	 */
	fun skipReason(context: Context, checkForNewPhotos: Boolean, minGeneration: Long? = null): String? =
		try {
			when {
				!hasFullMediaAccess(context) -> NO_PERMISSIONS
				MediaTrigger.pausesOnPowerSave(context) && context.getSystemService(PowerManager::class.java)?.isPowerSaveMode == true ->
					LOW_POWER
				MediaTrigger.requiresCharging(context) && isUnplugged(context) -> OFF_POWER
				checkForNewPhotos && !hasNewPhotos(context, minGeneration) -> NOTHING_NEW
				else -> null
			}
		} catch (t: Throwable) {
			// Throwable, not Exception: a platform API missing on an older Android version throws an Error.
			Log.w(TAG, "Wake check failed, waking the app", t)

			null
		}

	/**
	 * Mirrors the JS gate (isOnPower over expo-battery's state): only a reported unplug skips. expo-battery
	 * maps DISCHARGING, and NOT_CHARGING with nothing plugged in, to UNPLUGGED; everything else (charging,
	 * full, held while plugged in, unknown) counts as on power. An unreadable state wakes the app.
	 */
	private fun isUnplugged(context: Context): Boolean {
		val battery = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return false
		val status = battery.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
		val plugged = battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)

		return status == BatteryManager.BATTERY_STATUS_DISCHARGING ||
			(status == BatteryManager.BATTERY_STATUS_NOT_CHARGING && plugged == 0)
	}

	private fun hasFullMediaAccess(context: Context): Boolean {
		val declared = declaredPermissions(context) ?: return true

		return MEDIA_PERMISSIONS
			.filter { it in declared }
			.all { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }
	}

	private fun declaredPermissions(context: Context): Set<String>? {
		val packageManager = context.packageManager
		val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
			packageManager.getPackageInfo(context.packageName, PackageManager.PackageInfoFlags.of(PackageManager.GET_PERMISSIONS.toLong()))
		} else {
			@Suppress("DEPRECATION")
			packageManager.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS)
		}

		return info.requestedPermissions?.toSet()
	}

	/**
	 * Whether a selected album holds an image added or changed after the watermark (the generation the
	 * last completed pass started at) and after [minGeneration]. Edits count: camera upload re-uploads a
	 * photo whose content changed.
	 * Deleted and trashed rows, and other apps' pending rows, are excluded by MediaStore's default query,
	 * so removing a photo wakes nothing, and a camera's pending row wakes when it is published.
	 */
	private fun hasNewPhotos(context: Context, minGeneration: Long?): Boolean {
		val albumIds = MediaTrigger.albumIds(context)
		val watermark = MediaTrigger.watermark(context)

		if (albumIds.isEmpty() || (watermark == null && minGeneration == null)) {
			return true
		}

		return try {
			// Generations are per volume and not comparable across them. With a second volume mounted (an
			// SD card) the primary volume's watermark says nothing about it.
			if (MediaStore.getExternalVolumeNames(context).size > 1) {
				return true
			}

			// The generation fell below the watermark: the database was rebuilt (cleared, restored, OS
			// upgrade), so the watermark no longer means anything. Dropped, not just ignored: once the new
			// counter climbs back past it, a photo between the two would otherwise never wake the app.
			val generation = MediaStore.getGeneration(context, MediaStore.VOLUME_EXTERNAL_PRIMARY)

			if (watermark != null && generation < watermark) {
				MediaTrigger.dropWatermark(context)

				return true
			}

			// Same for the run's floor, which was read from the database before a rebuild.
			if (minGeneration != null && generation < minGeneration) {
				return true
			}

			val floor = maxOf(watermark ?: -1L, minGeneration ?: -1L)

			// likelihood() tells SQLite the generation range is almost never true, so it reads
			// generation_modified_index (only rows changed since the watermark) instead of bucket_index
			// (every photo in the selected albums). The provider never runs ANALYZE, and without the hint
			// the IN on bucket_id looks more selective to the planner, which made this check grow with
			// album size. Where the index is missing (media provider older than DB version 1409) the
			// hint changes nothing. A provider that rejected the function would throw, which wakes the app.
			val placeholders = albumIds.joinToString(",") { "?" }
			val args = Bundle().apply {
				putString(
					ContentResolver.QUERY_ARG_SQL_SELECTION,
					"${MediaStore.Images.Media.BUCKET_ID} IN ($placeholders) AND likelihood(${MediaStore.MediaColumns.GENERATION_MODIFIED} > ?, 0.000001)"
				)
				putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, (albumIds.toList() + floor.toString()).toTypedArray())
				putInt(ContentResolver.QUERY_ARG_LIMIT, 1)
			}

			context.contentResolver
				.query(MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), arrayOf(MediaStore.MediaColumns._ID), args, null)
				?.use { it.moveToFirst() }
				?: true
		} catch (e: Exception) {
			Log.w(TAG, "Checking for new photos failed, waking the app", e)

			true
		}
	}
}
