package expo.modules.t3devicekeys

import android.content.Context
import androidx.lifecycle.ProcessLifecycleInitializer
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.startup.Initializer
import androidx.work.WorkManagerInitializer

class RajeshTelemetryInitializer : Initializer<Unit> {
  override fun dependencies(): List<Class<out Initializer<*>>> =
    listOf(ProcessLifecycleInitializer::class.java, WorkManagerInitializer::class.java)

  override fun create(context: Context) {
    if (context.packageName == RajeshUpdate.PACKAGE) {
      val collector = RajeshTelemetry(context.applicationContext)
      telemetry = collector
      ProcessLifecycleOwner.get().lifecycle.addObserver(collector)
      RajeshTelemetryWorker.enqueue(context)
    }
  }

  companion object {
    @Volatile
    internal var telemetry: RajeshTelemetry? = null
      private set
  }
}
