package io.github.vjoy233.vradio.check

import io.github.vjoy233.vradio.consts.C
import io.github.vjoy233.vradio.data.CfgCodec
import io.github.vjoy233.vradio.data.HealthDomain
import io.github.vjoy233.vradio.data.Library
import io.github.vjoy233.vradio.data.Store
import io.github.vjoy233.vradio.model.Station

/** 所有体检通道共用：不可变探测快照 → 无锁探测 → 短提交域。
 * Library 及其缓存的提交调用在 Main；纯 JVM 用同一对象测试真实文件事务。 */
internal object HealthTransaction {
  enum class Probe { OK, DEAD, NET }
  data class Snapshot(val epoch: Long, val healthVersion: Long, val main: String, val personal: String,
    val stations: List<Station>)
  data class Result(val counts: IntArray, val revived: Set<String>, val completed: Set<String>)
  private fun copy(s: Station) = s.copy(u = s.u.toMutableList(), dU = s.dU.toList()).also {
    it.mo = s.mo?.toList(); it.dis = s.dis.toSet(); it.moManual = s.moManual
  }
  fun capture(lib: Library, list: List<Station>): Snapshot? = synchronized(HealthDomain.lock) {
    if (HealthDomain.importing || HealthDomain.publishing || !Store.isTrusted() || !lib.matchesPublishedText()) return null
    val snap = Store.snapshotVersioned()
    if (lib.cfg != CfgCodec.parse(snap.data[C.K_CFG]) || lib.healthMarks != Health.normalize(snap.data[C.K_HEALTH])) return null
    Snapshot(HealthDomain.epoch, snap.healthVersion, lib.mainText, lib.myText, list.map(::copy))
  }
  fun commit(lib: Library, snap: Snapshot, results: List<Pair<Station, Probe>>,
    itemIds: Map<String, Set<String>> = emptyMap(), now: Long = System.currentTimeMillis()): Result? = synchronized(HealthDomain.lock) {
    if (HealthDomain.importing || HealthDomain.publishing || HealthDomain.epoch != snap.epoch || lib.mainText != snap.main || lib.myText != snap.personal || !Store.healthVersionIs(snap.healthVersion)) return null
    val receipts = Store.healthReceipts()
    val marks = Health.normalize(Store.get(C.K_HEALTH), now)
    val counts = IntArray(4); val revived = HashSet<String>(); val completed = HashSet<String>()
    val seen = HashSet<String>()
    for ((s, verdict) in results) {
      require(snap.stations.any { it === s }) { "结果不属于探测快照" }
      if (!seen.add(s.key)) continue
      val ids = itemIds[s.key].orEmpty()
      if (ids.isNotEmpty() && ids.all { it in receipts }) continue
      if (verdict == Probe.NET) { counts[3]++; continue }
      if (verdict == Probe.OK) { if (marks.containsKey(s.key)) revived.add(s.key); Health.onAlive(marks, s.key); counts[0]++ }
      else { Health.onDead(marks, s.key, s.u, now); if (marks[s.key]?.perm == 1) counts[2]++ else counts[1]++ }
      completed.addAll(ids)
    }
    // 与旧 Library.saveHealth 相同的分档额度，操作只作用于当前 Store 的副本。
    var suspects = 0; var stopped = 0
    for (k in marks.keys.sortedBy { marks[it]?.t ?: 0L }) {
      val e = marks.getValue(k)
      if (e.perm > 0) { if (++stopped > C.HEALTH_STOPPED_CAP) marks.remove(k) }
      else if (++suspects > C.HEALTH_SUSPECT_CAP) marks.remove(k)
    }
    if (counts[0] + counts[1] + counts[2] == 0) return Result(counts, emptySet(), emptySet())
    val raw = Health.toJson(marks)
    val out = Store.commitHealth(raw, completed, snap.healthVersion)
    if (!out.ok) return null
    lib.acceptHealth(raw)
    Result(counts, revived, completed)
  }
}
