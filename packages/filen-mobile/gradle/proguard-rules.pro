# Keep rules for release builds (R8). Appended to android/app/proguard-rules.pro on prebuild (app.config.ts).
# A library's own consumer rules already apply; only what they miss belongs here: names that native code, reflection
# or persisted data look up at run time. A missing rule shows up only in a release build.

# The Documents Provider's uniffi bindings. JNA finds structures, their fields and callbacks by name and ships no rules.
-keep class com.sun.jna.** { *; }
-keep class uniffi.** { *; }
# Desktop only, never on Android.
-dontwarn java.awt.**

# Our native modules and provider: JNI entry points, and workers whose class names WorkManager stores across updates.
-keep class io.filen.** { *; }

# Looked up by descriptor from C++.
-keep class com.margelo.nitro.** { *; }
-keep class com.op.sqlite.** { *; }
-keep class com.swmansion.** { *; }
-keep class expo.modules.** { *; }
-keep interface com.facebook.react.uimanager.StateWrapper { *; }
-keep interface com.facebook.react.interfaces.TaskInterface { *; }

# react-native-gesture-handler sets a scroll view's touch delay through this React Native interface by reflection, and
# notify-kit preloads these classes by name.
-keep interface com.facebook.react.uimanager.HasChildPressedStateDelay { *; }
-keepnames class app.notifee.core.NotificationManager
-keepnames class app.notifee.core.model.ChannelModel
-keepnames class androidx.core.app.NotificationCompat$Builder
-keepnames class androidx.core.app.NotificationManagerCompat

# react-native-keyboard-controller reflects on its own and React Native's text input and scroll view.
-keep class com.reactnativekeyboardcontroller.** { *; }
-keepclassmembers class com.facebook.react.views.textinput.ReactEditText { *** mListeners; }
-keep class com.facebook.react.views.scroll.ReactNestedScrollView { *; }

# Created by name (ML Kit and Glide from the manifest, Fresco by reflection). Their libraries' rules keep the class
# only, and R8 no longer keeps a kept class's empty constructor with it.
-keepclassmembers class * implements com.google.firebase.components.ComponentRegistrar { <init>(); }
-keepclassmembers class * implements com.bumptech.glide.module.GlideModule { <init>(); }
-keepclassmembers class com.facebook.webpsupport.WebpBitmapFactoryImpl { <init>(); }

# Expo derives a JS error's code from its class name (ModuleNotFoundException is ERR_MODULE_NOT_FOUND).
-keepnames class * extends expo.modules.kotlin.exception.CodedException

# Line numbers for traces, resolved with the release's mapping.txt.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
