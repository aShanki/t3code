package expo.modules.t3devicekeys

import android.app.ActivityManager
import android.app.usage.UsageStatsManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.TrafficStats
import android.os.BatteryManager
import android.os.Build
import android.os.Process
import android.os.SystemClock
import androidx.core.content.ContextCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import java.util.Calendar
import java.util.Locale
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

internal class RajeshTelemetry(private val context: Context) : DefaultLifecycleObserver {
  private val preferences = context.getSharedPreferences(
    "rajesh-telemetry-v1",
    Context.MODE_PRIVATE
  )
  private val device = preferences.getString("device", null) ?: UUID.randomUUID().toString()
  private val days = JSONObject(preferences.getString("days", "{}") ?: "{}")
  private val version = RajeshUpdate.installedVersion(context)
  private var exitCursor = preferences.getLong("exitCursor", System.currentTimeMillis())
  private val previousPid = preferences.getInt("pid", -1)
  private val previousVersion = preferences.getInt("version", version)
  private var reportedThrough = preferences.getString("reportedThrough", "") ?: ""
  private var baseline = sample()
  private var foreground = false
  private var pluggedSinceSample = false
  private val powerReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      synchronized(this@RajeshTelemetry) { pluggedSinceSample = true }
    }
  }

  init {
    val today = dateKey(calendar(baseline.wallMs))
    val row = row(today)
    row.increment("processStarts", 1)
    val background = row.getJSONObject("background")
    background.increment("cpuMs", baseline.cpuMs)
    background.increment("elapsedMs", baseline.elapsedMs - Process.getStartElapsedRealtime())
    collectExits(today)
    save()
  }

  @Synchronized
  override fun onStart(owner: LifecycleOwner) {
    val today = recordSample()
    save()
    foreground = true
    val now = System.currentTimeMillis()
    if (now >= RajeshTelemetryWorker.uploadTime(now).timeInMillis &&
      days.keys().asSequence().any { it < today }
    ) {
      RajeshTelemetryWorker.catchUp(context)
    }
    ContextCompat.registerReceiver(
      context,
      powerReceiver,
      IntentFilter(Intent.ACTION_POWER_CONNECTED),
      ContextCompat.RECEIVER_NOT_EXPORTED
    )
  }

  @Synchronized
  override fun onStop(owner: LifecycleOwner) {
    recordSample()
    save()
    foreground = false
    context.unregisterReceiver(powerReceiver)
  }

  @Synchronized
  fun countUpdate(event: String) {
    val today = dateKey(calendar(System.currentTimeMillis()))
    row(today).increment(event, 1)
    save()
  }

  @Synchronized
  fun recordSocketCounters(json: String) {
    val delta = JSONObject(json)
    val today = dateKey(calendar(System.currentTimeMillis()))
    val sockets = row(today).objectAt("sockets")
    for (phase in listOf("foreground", "background")) {
      val phaseDelta = delta.optJSONObject(phase) ?: continue
      val phaseRow = sockets.objectAt(phase)
      for (key in phaseDelta.keys()) {
        val counts = phaseDelta.getJSONObject(key)
        val socket = phaseRow.objectAt(key)
        for (field in SOCKET_COUNTERS) socket.increment(field, counts.getLong(field))
      }
    }
    save()
  }

  @Synchronized
  fun report(): JSONObject? {
    val today = recordSample()
    collectExits(today)
    save()
    val pending = days.keys().asSequence().sorted()
      .filter { it < today }
      .map { days.getJSONObject(it) }.toList()
    if (pending.isEmpty()) return null
    return JSONObject()
      .put("schemaVersion", 1)
      .put("device", device)
      .put("days", JSONArray(pending))
      .let { JSONObject(it.toString()) }
  }

  @Synchronized
  fun acknowledge(report: JSONObject) {
    val sent = report.getJSONArray("days")
    for (index in 0 until sent.length()) {
      val day = sent.getJSONObject(index)
      val key = day.getString("date")
      if (days.optJSONObject(key)?.toString() == day.toString()) {
        days.remove(key)
        reportedThrough = maxOf(reportedThrough, key)
      }
    }
    save()
  }

  private fun recordSample(): String {
    val next = sample()
    val interval = Interval(baseline, next, foreground && !pluggedSinceSample)
    val today = dateKey(calendar(next.wallMs))
    val earliest = earliestDay(next.wallMs)
    val first = baseline.wallMs.coerceIn(earliest.timeInMillis, next.wallMs)
    val day = midnight(first)
    while (day.timeInMillis <= next.wallMs) {
      val key = dateKey(day)
      val from = day.timeInMillis
      day.add(Calendar.DATE, 1)
      val portion = interval.between(from, day.timeInMillis)
      if (portion != null) {
        val versionRow = row(if (key > reportedThrough) key else today)
        val phase = versionRow.getJSONObject(if (foreground) "foreground" else "background")
        portion.addTo(phase)
      }
    }
    baseline = next
    pluggedSinceSample = false
    row(today).put("standbyBucket", next.standbyBucket ?: JSONObject.NULL)
    return today
  }

  private fun sample(): Sample {
    val power = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
    val level = power?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
    val scale = power?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
    val battery = context.getSystemService(BatteryManager::class.java)
    val standbyBucket = if (Build.VERSION.SDK_INT >= 28) {
      context.getSystemService(UsageStatsManager::class.java).appStandbyBucket
    } else {
      null
    }
    return Sample(
      wallMs = System.currentTimeMillis(),
      elapsedMs = SystemClock.elapsedRealtime(),
      cpuMs = Process.getElapsedCpuTime(),
      rxBytes = TrafficStats.getUidRxBytes(Process.myUid()).takeIf { it >= 0 },
      txBytes = TrafficStats.getUidTxBytes(Process.myUid()).takeIf { it >= 0 },
      unplugged = power?.getIntExtra(BatteryManager.EXTRA_PLUGGED, -1) == 0,
      batteryPercent = if (scale > 0 &&
        level in 0..scale
      ) {
        (100L * level + scale / 2) / scale
      } else {
        null
      },
      chargeUah = battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CHARGE_COUNTER)
        .toLong().takeIf { it >= 0 },
      standbyBucket = standbyBucket
    )
  }

  private fun collectExits(today: String) {
    if (Build.VERSION.SDK_INT < 30) return
    val earliest = earliestDay(System.currentTimeMillis()).timeInMillis
    val manager = context.getSystemService(ActivityManager::class.java)
    val exits = manager.getHistoricalProcessExitReasons(context.packageName, 0, 0)
    for (exit in exits) {
      if (exit.timestamp > exitCursor && exit.timestamp >= earliest) {
        val day = dateKey(calendar(exit.timestamp))
        val exitVersion = if (exit.pid == previousPid) previousVersion else version
        row(if (day > reportedThrough) day else today, exitVersion)
          .getJSONObject("exitReasons").increment(exit.reason.toString(), 1)
      }
    }
    exitCursor = maxOf(exitCursor, exits.maxOfOrNull { it.timestamp } ?: 0)
  }

  private fun row(key: String, versionCode: Int = version): JSONObject {
    val entry = days.optJSONObject(key) ?: JSONObject()
      .put("date", key)
      .put("versions", JSONArray())
      .also { days.put(key, it) }
    val versions = entry.getJSONArray("versions")
    for (index in 0 until versions.length()) {
      val row = versions.getJSONObject(index)
      if (row.getInt("versionCode") == versionCode) return row
    }
    return JSONObject()
      .put("versionCode", versionCode)
      .put("model", Build.MODEL)
      .put("androidVersion", Build.VERSION.RELEASE)
      .put("foreground", JSONObject())
      .put("background", JSONObject())
      .put("exitReasons", JSONObject())
      .put("standbyBucket", baseline.standbyBucket ?: JSONObject.NULL)
      .also { versions.put(it) }
  }

  private fun save() {
    val cutoff = dateKey(earliestDay(System.currentTimeMillis()))
    val keys = days.keys().asSequence().sorted().toList()
    keys.filter { it < cutoff }.forEach(days::remove)
    keys.take((keys.size - RETENTION_DAYS).coerceAtLeast(0)).forEach(days::remove)
    preferences.edit().putString("device", device).putString("days", days.toString())
      .putLong("exitCursor", exitCursor).putString("reportedThrough", reportedThrough)
      .putInt("pid", Process.myPid()).putInt("version", version).apply()
  }

  private data class Sample(
    val wallMs: Long,
    val elapsedMs: Long,
    val cpuMs: Long,
    val rxBytes: Long?,
    val txBytes: Long?,
    val unplugged: Boolean,
    val batteryPercent: Long?,
    val chargeUah: Long?,
    val standbyBucket: Int?
  )

  private class Interval(
    private val start: Sample,
    private val end: Sample,
    allowBattery: Boolean
  ) {
    private val elapsedMs = end.elapsedMs - start.elapsedMs
    private val cpuMs = end.cpuMs - start.cpuMs
    private val rxBytes = delta(start.rxBytes, end.rxBytes)?.takeIf { it >= 0 }
    private val txBytes = delta(start.txBytes, end.txBytes)?.takeIf { it >= 0 }
    private val onBattery = allowBattery && start.unplugged && end.unplugged
    private val percent = if (onBattery) delta(end.batteryPercent, start.batteryPercent) else null
    private val charge = if (onBattery) delta(end.chargeUah, start.chargeUah) else null

    // Counters only have endpoints, so split intervals that cross midnight by wall time.
    fun between(from: Long, until: Long): Portion? {
      val wallMs = end.wallMs - start.wallMs
      if (wallMs <= 0) {
        return if (end.wallMs in from until until) part(0.0, 1.0) else null
      }
      val lower = maxOf(start.wallMs, from)
      val upper = minOf(end.wallMs, until)
      return if (upper > lower) {
        part((lower - start.wallMs).toDouble() / wallMs, (upper - start.wallMs).toDouble() / wallMs)
      } else {
        null
      }
    }

    private fun part(lower: Double, upper: Double): Portion {
      fun share(total: Long) = (total * upper).toLong() - (total * lower).toLong()
      return Portion(
        share(elapsedMs),
        share(cpuMs),
        rxBytes?.let(::share),
        txBytes?.let(::share),
        percent?.let(::share),
        charge?.let(::share)
      )
    }

    private fun delta(start: Long?, end: Long?) = if (start != null &&
      end != null
    ) {
      end - start
    } else {
      null
    }
  }

  private data class Portion(
    val elapsedMs: Long,
    val cpuMs: Long,
    val rxBytes: Long?,
    val txBytes: Long?,
    val batteryPercentDrop: Long?,
    val batteryChargeDropUah: Long?
  ) {
    fun addTo(phase: JSONObject) {
      phase.increment("elapsedMs", elapsedMs)
      phase.increment("cpuMs", cpuMs)
      rxBytes?.let { phase.increment("rxBytes", it) }
      txBytes?.let { phase.increment("txBytes", it) }
      batteryPercentDrop?.let {
        phase.increment("batteryPercentDrop", it)
        phase.increment("batteryPercentMs", elapsedMs)
      }
      batteryChargeDropUah?.let {
        phase.increment("batteryChargeDropUah", it)
        phase.increment("batteryChargeMs", elapsedMs)
      }
    }
  }

  companion object {
    private const val RETENTION_DAYS = 14
    private val SOCKET_COUNTERS = listOf(
      "framesSent",
      "bytesSent",
      "framesReceived",
      "bytesReceived",
      "acksSent",
      "opens",
      "closes",
    )

    private fun JSONObject.objectAt(key: String): JSONObject =
      optJSONObject(key) ?: JSONObject().also { put(key, it) }

    private fun calendar(ms: Long) = Calendar.getInstance(Locale.ROOT).apply { timeInMillis = ms }

    private fun midnight(ms: Long) = calendar(ms).apply {
      set(Calendar.HOUR_OF_DAY, 0)
      set(Calendar.MINUTE, 0)
      set(Calendar.SECOND, 0)
      set(Calendar.MILLISECOND, 0)
    }

    private fun earliestDay(ms: Long) = midnight(ms).apply {
      add(Calendar.DATE, 1 - RETENTION_DAYS)
    }

    private fun dateKey(date: Calendar) = String.format(
      Locale.ROOT,
      "%04d-%02d-%02d",
      date.get(Calendar.YEAR),
      date.get(Calendar.MONTH) + 1,
      date.get(Calendar.DAY_OF_MONTH)
    )

    private fun JSONObject.increment(key: String, amount: Long) {
      put(key, optLong(key) + amount)
    }
  }
}
