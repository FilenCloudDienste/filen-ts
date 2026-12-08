package io.filen.homescreen

import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.os.SystemClock
import java.util.concurrent.atomic.AtomicReference

/**
 * Pinned home screen shortcuts. A shortcut's id is its target, "<kind>:<uuid>" (the JS side builds and parses
 * it), so it needs no registry of its own.
 */
object HomeScreenShortcuts {
	const val EXTRA_TARGET = "io.filen.homescreen.TARGET"

	// `at` is SystemClock.elapsedRealtime(), which keeps counting while the device sleeps. JS decides how old a
	// tap may be (homeScreenTarget.ts), from its age.
	class Tap(val target: String, private val at: Long) {
		fun ageMs(): Long = SystemClock.elapsedRealtime() - at
	}

	// The last tapped shortcut until JS takes it. Held by the process, not by an Activity's intent: the system
	// redelivers an intent when it recreates the Activity, which would open the item again.
	private val pendingTap = AtomicReference<Tap?>(null)

	@Volatile
	private var listener: (() -> Unit)? = null

	fun setListener(next: () -> Unit) {
		listener = next
	}

	// A reload can create the next module before it destroys this one, so only the current listener is removed.
	fun removeListener(current: () -> Unit) {
		if (listener === current) {
			listener = null
		}
	}

	fun onTapped(target: String) {
		pendingTap.set(Tap(target, SystemClock.elapsedRealtime()))
		listener?.invoke()
	}

	fun takeTap(): Tap? = pendingTap.getAndSet(null)

	fun isSupported(context: Context): Boolean = manager(context)?.isRequestPinShortcutSupported == true

	/** Asks the launcher to pin a shortcut. True once asked: whether the user accepts is not reported. */
	fun pin(context: Context, target: String, label: String): Boolean {
		val intent = Intent(Intent.ACTION_VIEW)
			.setClass(context, HomeScreenShortcutActivity::class.java)
			.putExtra(EXTRA_TARGET, target)
		val shortcut = ShortcutInfo.Builder(context, target)
			.setShortLabel(label)
			.setLongLabel(label)
			.setIcon(Icon.createWithResource(context, iconOf(target)))
			.setIntent(intent)
			.build()

		return manager(context)?.requestPinShortcut(shortcut, null) == true
	}

	/**
	 * Relabels the pinned shortcuts `labelOf` gives a label for. Unchanged ones are left alone. False when the
	 * system refused the update.
	 */
	fun relabel(context: Context, labelOf: (target: String) -> String?): Boolean {
		val manager = manager(context) ?: return true
		val updates = manager.getShortcuts(ShortcutManager.FLAG_MATCH_PINNED).mapNotNull { shortcut ->
			val label = labelOf(shortcut.id)

			if (label == null || label == shortcut.shortLabel?.toString()) {
				null
			} else {
				// An update keeps every field it leaves unset.
				ShortcutInfo.Builder(context, shortcut.id).setShortLabel(label).setLongLabel(label).build()
			}
		}

		return updates.isEmpty() || manager.updateShortcuts(updates)
	}

	fun kindOf(target: String): String = target.substringBefore(':')

	private fun manager(context: Context): ShortcutManager? = context.getSystemService(ShortcutManager::class.java)

	private fun iconOf(target: String): Int = when (kindOf(target)) {
		"note" -> R.drawable.filen_shortcut_note
		"chat" -> R.drawable.filen_shortcut_chat
		else -> R.drawable.filen_shortcut_directory
	}
}
