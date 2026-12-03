package io.filen.mediatrigger

import android.app.Application
import android.content.Context
import android.util.Log
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package

/** Hooks process start, for [MediaTrigger.recoverOnProcessStart]. */
class FilenMediaTriggerPackage : Package {
	override fun createApplicationLifecycleListeners(context: Context): List<ApplicationLifecycleListener> =
		listOf(
			object : ApplicationLifecycleListener {
				override fun onCreate(application: Application) {
					// Off the main thread: it queries MediaStore and WorkManager's database. A daemon, so it
					// never holds the process up.
					Thread({
						try {
							MediaTrigger.recoverOnProcessStart(application)
						} catch (t: Throwable) {
							// Throwable: an uncaught Error here would kill the process at every start.
							Log.w("FilenMediaTrigger", "Recovery check after process start failed", t)
						}
					}, "FilenMediaTriggerStartup").apply {
						isDaemon = true
					}.start()
				}
			}
		)
}
