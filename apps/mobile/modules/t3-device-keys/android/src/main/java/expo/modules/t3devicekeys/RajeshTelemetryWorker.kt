package expo.modules.t3devicekeys

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.await
import java.io.IOException
import java.net.URL
import java.util.Calendar
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class RajeshTelemetryWorker(context: Context, parameters: WorkerParameters) :
  CoroutineWorker(context, parameters) {
  override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
    val telemetry = RajeshTelemetryInitializer.telemetry ?: return@withContext Result.success()
    val now = System.currentTimeMillis()
    val today = uploadTime(now)
    if (now < today.timeInMillis) {
      reschedule(today.timeInMillis)
      return@withContext Result.success()
    }

    val report = telemetry.report()
    val uploaded = report == null || send(report.toString().toByteArray(Charsets.UTF_8))
    if (report != null && uploaded) telemetry.acknowledge(report)
    // A missed window (phone off the tailnet) keeps retrying until a report gets through.
    today.add(Calendar.DATE, 1)
    reschedule(if (uploaded) today.timeInMillis else System.currentTimeMillis() + RETRY_MS)
    Result.success()
  }

  private suspend fun reschedule(at: Long) {
    WorkManager.getInstance(applicationContext).enqueueUniquePeriodicWork(
      WORK_NAME,
      ExistingPeriodicWorkPolicy.UPDATE,
      request(at)
    ).await()
  }

  private fun send(bytes: ByteArray): Boolean {
    val connection = URL(ENDPOINT).openConnection() as HttpsURLConnection
    return try {
      connection.instanceFollowRedirects = false
      connection.connectTimeout = 15_000
      connection.readTimeout = 15_000
      connection.requestMethod = "POST"
      connection.setRequestProperty("Content-Type", "application/json")
      connection.setFixedLengthStreamingMode(bytes.size)
      connection.doOutput = true
      connection.outputStream.use { it.write(bytes) }
      connection.responseCode in 200..299
    } catch (_: IOException) {
      false
    } finally {
      connection.disconnect()
    }
  }

  companion object {
    private const val WORK_NAME = "rajesh-chat-telemetry"
    private const val CATCH_UP_NAME = "rajesh-chat-telemetry-catch-up"
    private val RETRY_MS = TimeUnit.HOURS.toMillis(1)
    private const val ENDPOINT =
      "https://ashanks-mac-mini.tail044b4.ts.net:4790/rajesh-chat/telemetry"

    fun enqueue(context: Context) {
      val now = System.currentTimeMillis()
      val next = uploadTime(now)
      if (now >= next.timeInMillis) next.add(Calendar.DATE, 1)
      WorkManager.getInstance(context).enqueueUniquePeriodicWork(
        WORK_NAME,
        ExistingPeriodicWorkPolicy.KEEP,
        request(next.timeInMillis)
      )
    }

    /** Sends a report that missed its window as soon as the app is opened with a network. */
    fun catchUp(context: Context) {
      WorkManager.getInstance(context).enqueueUniqueWork(
        CATCH_UP_NAME,
        ExistingWorkPolicy.KEEP,
        OneTimeWorkRequestBuilder<RajeshTelemetryWorker>()
          .setConstraints(networkConstraints())
          .build()
      )
    }

    private fun networkConstraints() =
      Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    private fun request(at: Long) =
      PeriodicWorkRequestBuilder<RajeshTelemetryWorker>(1, TimeUnit.DAYS)
        .setNextScheduleTimeOverride(at)
        .setConstraints(networkConstraints())
        .build()

    internal fun uploadTime(now: Long) = Calendar.getInstance().apply {
      timeInMillis = now
      set(Calendar.HOUR_OF_DAY, 2)
      set(Calendar.MINUTE, 30)
      set(Calendar.SECOND, 0)
      set(Calendar.MILLISECOND, 0)
    }
  }
}
