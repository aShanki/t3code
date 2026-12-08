package expo.modules.t3devicekeys

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import java.io.File
import java.net.URL
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

object RajeshUpdate {
  const val PACKAGE = "tech.ashank.t3code.chat"
  private const val MAX_BYTES = 300L * 1024 * 1024
  private const val MAX_REDIRECTS = 5
  private val digestPattern = Regex("[a-f0-9]{64}")
  private val downloadLock = Mutex()

  internal fun releaseUrl(versionCode: Int) =
    "https://github.com/aShanki/t3code/releases/download/rajesh-chat-v$versionCode/rajesh-chat-arm64.apk"

  internal fun validDownloadHost(url: URL) =
    url.protocol == "https" &&
      url.userInfo == null &&
      (url.port == -1 || url.port == 443) &&
      (url.host == "github.com" || url.host.endsWith(".githubusercontent.com"))

  @Suppress("DEPRECATION")
  fun installedVersion(context: Context): Int =
    context.packageManager.getPackageInfo(context.packageName, 0).versionCode

  private fun downloads(context: Context) = File(context.cacheDir, "rajesh-updates")

  suspend fun clearDownload(context: Context) {
    downloadLock.withLock { downloads(context).deleteRecursively() }
  }

  fun isForeground() = ProcessLifecycleOwner.get().lifecycle.currentState
    .isAtLeast(Lifecycle.State.STARTED)

  fun canInstall(context: Context) =
    Build.VERSION.SDK_INT < 26 || context.packageManager.canRequestPackageInstalls()

  fun openInstallSettings(context: Context) {
    require(context.packageName == PACKAGE) { "Updates are unavailable for this app." }
    context.startActivity(
      Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$PACKAGE"))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    )
  }

  suspend fun install(
    context: Context,
    sha256: String,
    versionCode: Int,
    background: Boolean = false
  ): String = downloadLock.withLock {
    require(context.packageName == PACKAGE) { "Updates are unavailable for this app." }
    require(digestPattern.matches(sha256)) { "Invalid update digest." }
    if (!canInstall(context)) return@withLock "permission-required"
    if (background && withContext(Dispatchers.Main) { isForeground() }) return@withLock "submitted"
    if (RajeshInstaller.hasSession(context)) return@withLock "submitted"
    require(versionCode > installedVersion(context)) {
      "This update is not newer than the installed app."
    }
    val directory = downloads(context)
    check(directory.exists() || directory.mkdirs()) { "Cannot create the update folder." }
    val file = File(directory, "update.apk")
    try {
      check(download(URL(releaseUrl(versionCode)), file) == sha256) {
        "The update's checksum did not match."
      }
      verifyArchive(context.packageManager, file, versionCode)
      RajeshInstaller.install(context, file, background)
    } finally {
      file.delete()
    }
    "submitted"
  }

  /** Writes the file and returns its SHA-256, following redirects only between GitHub's hosts. */
  private suspend fun download(start: URL, file: File): String {
    val scope = currentCoroutineContext()
    var url = start
    repeat(MAX_REDIRECTS + 1) {
      scope.ensureActive()
      require(validDownloadHost(url)) { "The update came from an unexpected host." }
      val connection = url.openConnection() as HttpsURLConnection
      try {
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 15_000
        connection.readTimeout = 30_000
        connection.setRequestProperty("User-Agent", "Rajesh-chat")
        val status = connection.responseCode
        if (status in 300..399) {
          url =
            URL(
              url,
              connection.getHeaderField("Location") ?: error("The download redirect was empty.")
            )
          return@repeat
        }
        check(status == 200) { "The download failed ($status)." }
        val digest = MessageDigest.getInstance("SHA-256")
        var bytes = 0L
        connection.inputStream.use { input ->
          file.outputStream().use { output ->
            val buffer = ByteArray(65_536)
            while (true) {
              scope.ensureActive()
              val count = input.read(buffer)
              if (count < 0) break
              bytes += count
              check(bytes <= MAX_BYTES) { "The update is too large." }
              digest.update(buffer, 0, count)
              output.write(buffer, 0, count)
            }
          }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
      } finally {
        connection.disconnect()
      }
    }
    error("The download redirected too many times.")
  }

  // GET_SIGNATURES is the flag getPackageArchiveInfo honours on every supported Android version.
  @Suppress("DEPRECATION")
  private fun verifyArchive(packages: PackageManager, file: File, versionCode: Int) {
    val archive =
      packages.getPackageArchiveInfo(file.absolutePath, PackageManager.GET_SIGNATURES)
        ?: error("The update is not a valid Android package.")
    check(archive.packageName == PACKAGE && archive.versionCode == versionCode) {
      "The update's package or version did not match."
    }
    val installed = packages.getPackageInfo(PACKAGE, PackageManager.GET_SIGNATURES).signatures
    val offered = archive.signatures
    check(!offered.isNullOrEmpty() && offered.toSet() == installed?.toSet()) {
      "The update's signing certificate did not match."
    }
  }
}
