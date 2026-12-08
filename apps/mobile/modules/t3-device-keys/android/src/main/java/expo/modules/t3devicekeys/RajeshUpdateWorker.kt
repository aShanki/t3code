package expo.modules.t3devicekeys

import android.content.Context
import android.util.Log
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.io.IOException
import java.net.URL
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

class RajeshUpdateWorker(context: Context, parameters: WorkerParameters) :
  CoroutineWorker(context, parameters) {
  override suspend fun doWork(): Result {
    val context = applicationContext
    if (context.packageName != RajeshUpdate.PACKAGE) return Result.success()
    RajeshTelemetryInitializer.telemetry?.countUpdate("updateWorkerRuns")
    if (withContext(Dispatchers.Main) { RajeshUpdate.isForeground() }) {
      return Result.success()
    }
    return withContext(Dispatchers.IO) {
      try {
        val release = fetchLatestRelease()?.let {
          parseRelease(it, RajeshUpdate.installedVersion(context))
        }
        if (release == null) {
          RajeshUpdate.clearDownload(context)
        } else {
          RajeshUpdate.install(context, release.sha256, release.versionCode, background = true)
        }
        Result.success()
      } catch (error: IOException) {
        Log.w(TAG, "Could not download a Rajesh chat update", error)
        Result.retry()
      }
    }
  }

  companion object {
    private const val TAG = "RajeshUpdateWorker"
    private const val WORK_NAME = "rajesh-chat-update"
    private const val LATEST_URL = "https://api.github.com/repos/aShanki/t3code/releases/latest"
    private const val ASSET_NAME = "rajesh-chat-arm64.apk"
    private val tagPattern = Regex("rajesh-chat-v([1-9][0-9]*)")
    private val digestPattern = Regex("sha256:([a-f0-9]{64})")

    fun enqueue(context: Context) {
      if (context.packageName != RajeshUpdate.PACKAGE) return
      val work = PeriodicWorkRequestBuilder<RajeshUpdateWorker>(6, TimeUnit.HOURS)
        .setInitialDelay(6, TimeUnit.HOURS)
        .setConstraints(
          Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .setRequiresBatteryNotLow(true)
            .build()
        )
        .build()
      WorkManager.getInstance(context).enqueueUniquePeriodicWork(
        WORK_NAME,
        ExistingPeriodicWorkPolicy.KEEP,
        work
      )
    }

    private fun fetchLatestRelease(): JSONObject? {
      val connection = URL(LATEST_URL).openConnection() as HttpsURLConnection
      try {
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 15_000
        connection.readTimeout = 15_000
        connection.setRequestProperty("Accept", "application/vnd.github+json")
        connection.setRequestProperty("User-Agent", "Rajesh-chat")
        val status = connection.responseCode
        if (status == 404) return null
        check(status == 200) { "Update check failed ($status)." }
        return connection.inputStream.bufferedReader().use { JSONObject(it.readText()) }
      } finally {
        connection.disconnect()
      }
    }

    private data class Release(val versionCode: Int, val sha256: String)

    @Suppress("ReturnCount")
    private fun parseRelease(release: JSONObject, installedVersion: Int): Release? {
      if (release.opt("draft") != false || release.opt("prerelease") != false) return null
      val tag = release.opt("tag_name") as? String ?: return null
      val version = tagPattern.matchEntire(tag)?.groupValues?.get(1)?.toIntOrNull() ?: return null
      if (version <= installedVersion || version > 2_100_000_000) return null

      val assets = release.optJSONArray("assets") ?: return null
      val asset = (0 until assets.length()).mapNotNull(assets::optJSONObject)
        .singleOrNull { it.opt("name") == ASSET_NAME } ?: return null
      if (asset.opt("browser_download_url") != RajeshUpdate.releaseUrl(version)) return null
      val digest = asset.opt("digest") as? String ?: return null
      val sha256 = digestPattern.matchEntire(digest)?.groupValues?.get(1) ?: return null
      return Release(version, sha256)
    }
  }
}
