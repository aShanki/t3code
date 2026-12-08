package expo.modules.t3devicekeys

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.util.Log
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

internal object RajeshInstaller {
  private const val CHANNEL = "rajesh-updates"
  private const val TAG = "RajeshInstaller"
  private val replies = ConcurrentHashMap<Int, CompletableDeferred<Unit>>()

  fun hasSession(context: Context): Boolean {
    val installer = context.packageManager.packageInstaller
    return installer.mySessions.any { session ->
      if (session.appPackageName != RajeshUpdate.PACKAGE) {
        false
      } else if (session.isActive || Build.VERSION.SDK_INT < 26 || session.isSealed) {
        true
      } else {
        installer.abandonSession(session.sessionId)
        false
      }
    }
  }

  suspend fun install(context: Context, file: File, background: Boolean) {
    val installer = context.packageManager.packageInstaller
    val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
    params.setAppPackageName(RajeshUpdate.PACKAGE)
    params.setSize(file.length())
    if (Build.VERSION.SDK_INT >= 31) {
      params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
    }
    if (Build.VERSION.SDK_INT >= 34) params.setRequestUpdateOwnership(true)

    val id = installer.createSession(params)
    val reply = CompletableDeferred<Unit>()
    var committed = false
    try {
      installer.openSession(id).use { session ->
        stage(session, file)
        withContext(Dispatchers.Main) {
          // Recheck on the activity lifecycle thread after staging the APK.
          if (background && RajeshUpdate.isForeground()) return@withContext
          val callback = requireNotNull(statusCallback(context, id, 0))
          replies[id] = reply
          session.commit(callback.intentSender)
          committed = true
        }
      }
      if (committed) {
        check(withTimeoutOrNull(120_000) { reply.await() } != null) {
          "Android did not report the update status."
        }
      }
    } finally {
      replies.remove(id)
      if (!committed) {
        statusCallback(context, id, PendingIntent.FLAG_NO_CREATE)?.cancel()
        installer.abandonSession(id)
      }
    }
  }

  private fun stage(session: PackageInstaller.Session, file: File) {
    session.openWrite("base.apk", 0, file.length()).use { output ->
      file.inputStream().use { it.copyTo(output) }
      session.fsync(output)
    }
    file.delete()
  }

  private fun statusCallback(context: Context, id: Int, flags: Int): PendingIntent? =
    PendingIntent.getBroadcast(
      context,
      id,
      Intent(context, RajeshInstallReceiver::class.java),
      flags or if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
    )

  @Suppress("DEPRECATION")
  fun receive(context: Context, result: Intent) {
    val id = result.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)
    if (id == -1) return
    val status = result.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
    val reply = replies.remove(id)
    if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
      val confirmation = result.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
      if (confirmation != null && showConfirmation(context, id, confirmation)) {
        reply?.complete(Unit)
      } else {
        context.packageManager.packageInstaller.abandonSession(id)
        reply?.completeExceptionally(
          IllegalStateException("Open Rajesh chat to confirm the update.")
        )
      }
      return
    }

    statusCallback(context, id, PendingIntent.FLAG_NO_CREATE)?.cancel()
    context.getSystemService(NotificationManager::class.java).cancel(CHANNEL, id)
    if (status == PackageInstaller.STATUS_SUCCESS) {
      RajeshTelemetryInitializer.telemetry?.countUpdate("updateInstalls")
      reply?.complete(Unit)
    } else {
      val message = result.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        ?: "Android could not install the update ($status)."
      Log.w(TAG, message)
      reply?.completeExceptionally(IllegalStateException(message))
    }
  }

  private fun showConfirmation(context: Context, id: Int, confirmation: Intent): Boolean {
    confirmation.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    if (RajeshUpdate.isForeground()) {
      try {
        context.startActivity(confirmation)
        return true
      } catch (error: ActivityNotFoundException) {
        Log.w(TAG, "Could not open the Android installer", error)
      }
    }

    return notifyConfirmation(context, id, confirmation)
  }

  @Suppress("DEPRECATION")
  private fun notifyConfirmation(context: Context, id: Int, confirmation: Intent): Boolean {
    val notifications = context.getSystemService(NotificationManager::class.java)
    val channelBlocked = if (Build.VERSION.SDK_INT >= 26) {
      notifications.createNotificationChannel(
        NotificationChannel(
          CHANNEL,
          context.getString(R.string.rajesh_update_channel),
          NotificationManager.IMPORTANCE_DEFAULT
        )
      )
      notifications.getNotificationChannel(CHANNEL).importance ==
        NotificationManager.IMPORTANCE_NONE
    } else {
      false
    }
    if (channelBlocked || !notifications.areNotificationsEnabled()) return false
    val notification = if (Build.VERSION.SDK_INT >= 26) {
      Notification.Builder(context, CHANNEL)
    } else {
      Notification.Builder(context)
    }

    val tap = PendingIntent.getActivity(context, id, confirmation, PendingIntent.FLAG_IMMUTABLE)
    notifications.notify(
      CHANNEL,
      id,
      notification
        .setSmallIcon(android.R.drawable.stat_sys_download_done)
        .setContentTitle(context.getString(R.string.rajesh_update_confirmation))
        .setContentIntent(tap)
        .setAutoCancel(true)
        .build()
    )
    return true
  }
}

class RajeshInstallReceiver : BroadcastReceiver() {
  override fun onReceive(
    context: Context,
    intent: Intent
  ) {
    if (context.packageName == RajeshUpdate.PACKAGE) RajeshInstaller.receive(context, intent)
  }
}
