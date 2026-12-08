package io.filen.homescreen

import android.content.Context
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** The JS side of [HomeScreenShortcuts] (wrapped by modules/filen-home-screen/index.ts). */
class FilenHomeScreenModule : Module() {
	private val context: Context
		get() = appContext.reactContext?.applicationContext ?: throw Exceptions.ReactContextLost()

	private val onTapped: () -> Unit = { sendEvent("onShortcutTapped") }

	override fun definition() = ModuleDefinition {
		Name("FilenHomeScreen")

		Events("onShortcutTapped")

		OnCreate {
			HomeScreenShortcuts.setListener(onTapped)
		}

		OnDestroy {
			HomeScreenShortcuts.removeListener(onTapped)
		}

		Function("isSupported") {
			HomeScreenShortcuts.isSupported(context)
		}

		Function("takeTap") {
			HomeScreenShortcuts.takeTap()?.let { mapOf("target" to it.target, "ageMs" to it.ageMs().toDouble()) }
		}

		// Async, so they run off the JS thread: each waits on the system's shortcut service.
		AsyncFunction("pin") { target: String, label: String ->
			HomeScreenShortcuts.pin(context, target, label)
		}

		AsyncFunction("setLabel") { target: String, label: String ->
			HomeScreenShortcuts.relabel(context) { if (it == target) label else null }
		}

		AsyncFunction("setLabelsByKind") { labels: Map<String, String> ->
			HomeScreenShortcuts.relabel(context) { labels[HomeScreenShortcuts.kindOf(it)] }
		}
	}
}
