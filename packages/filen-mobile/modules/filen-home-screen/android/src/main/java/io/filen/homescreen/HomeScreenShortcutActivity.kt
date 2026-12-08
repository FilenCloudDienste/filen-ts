package io.filen.homescreen

import android.app.Activity
import android.os.Bundle

/** What a pinned shortcut starts: hands its target to JS and brings the app to the front as its icon would. */
class HomeScreenShortcutActivity : Activity() {
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)

		intent.getStringExtra(HomeScreenShortcuts.EXTRA_TARGET)?.let { HomeScreenShortcuts.onTapped(it) }

		packageManager.getLaunchIntentForPackage(packageName)?.let { startActivity(it) }

		// Theme.NoDisplay requires finishing before onResume.
		finish()
	}
}
