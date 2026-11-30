package io.github.vjoy233.vradio.check

import io.github.vjoy233.vradio.check.HealthTransaction.Probe
import io.github.vjoy233.vradio.model.Station
import kotlinx.coroutines.CancellationException

/** 所有体检通道同口径：任一启用源成功即活；有未知网络结果且无成功源时不能确认死台。 */
internal suspend fun probeHealth(s: Station, check: suspend (String) -> CheckStream.Verdict,
  record: (String, CheckStream.Verdict) -> Unit = { _, _ -> }): Probe {
  val urls = s.effOrder().map { s.u[it] } // 顺序探测所有启用源（至多 6 条），不能只测前四条就判全死。
  var net = false
  for (u in urls) {
    val v = try { check(u) } catch (e: CancellationException) { throw e } catch (_: Exception) { return Probe.NET }
    runCatching { record(u, v) }
    if (v.ok) return Probe.OK
    if (v.code == CheckStream.Verdict.Code.NETWORK) net = true
  }
  return if (urls.isEmpty() || net) Probe.NET else Probe.DEAD
}
