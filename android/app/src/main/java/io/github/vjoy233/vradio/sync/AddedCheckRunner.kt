package io.github.vjoy233.vradio.sync

import io.github.vjoy233.vradio.check.HealthTransaction
import io.github.vjoy233.vradio.data.Library
import io.github.vjoy233.vradio.data.HealthDomain
import io.github.vjoy233.vradio.data.Store
import io.github.vjoy233.vradio.model.Station
import kotlinx.coroutines.sync.withLock

/** 一轮有界恢复；策略/手动优先/调度由 AppVm 注入，JVM 测试运行同一条发布→恢复→提交链。 */
internal class AddedCheckRunner(
  private val recovery: AddedCheckRecovery,
  private val capture: suspend (List<AddedCheckRecovery.Item>) -> Captured?,
  private val probe: suspend (List<Station>) -> List<Pair<Station, HealthTransaction.Probe>>,
  private val commit: suspend (HealthTransaction.Snapshot, List<Pair<Station, HealthTransaction.Probe>>, Map<String, Set<String>>) -> Boolean,
  private val valid: () -> Boolean,
) {
  data class Result(val remaining: Int, val completed: Int)
  data class Captured(val health: HealthTransaction.Snapshot, val ids: Map<String, Set<String>>)
  private var offset = 0
  suspend fun pendingCount(): Int = SyncBarrier.mutex.withLock { recovery.cleanup(Store.healthReceipts()).items.size }
  suspend fun runOnce(): Result {
    val state = SyncBarrier.mutex.withLock { recovery.cleanup(Store.healthReceipts()) }
    if (state.items.isEmpty() || !valid()) return Result(state.items.size, 0)
    // 每轮最多 32 个任务，轮转使不可测/NET 项不饿死后面的任务。
    val rotated = state.items.drop(offset % state.items.size) + state.items.take(offset % state.items.size)
    val items = rotated.take(32); offset = (offset + items.size) % state.items.size
    val captured = capture(items) ?: return Result(state.items.size, 0)
    val snap = captured.health
    if (state.assets["radio.txt"] != null && hashText(snap.main) != state.assets["radio.txt"]) return Result(state.items.size, 0)
    if (!valid()) return Result(state.items.size, 0)
    val results = probe(snap.stations)
    if (!valid()) return Result(state.items.size, 0)
    val committed = SyncBarrier.mutex.withLock {
      val current = recovery.recover()
      if (current.generation != state.generation || !valid()) false else commit(snap, results, captured.ids)
    }
    if (!committed) return Result(state.items.size, 0)
    val rest = SyncBarrier.mutex.withLock { recovery.cleanup(Store.healthReceipts()) }
    val receipts = Store.healthReceipts()
    return Result(rest.items.size, state.items.count { it.id in receipts })
  }

  companion object {
    private fun resolve(lib: Library, item: AddedCheckRecovery.Item): Station? {
      val matches = lib.stations.filter { s -> item.urls.any { it in s.u } }
      val keyed = item.category.takeIf { it.isNotBlank() }?.let { category ->
        matches.filter { it.key == "$category|${item.name}" }.singleOrNull()
      }
      return (keyed ?: matches.singleOrNull())?.takeIf {
        !it.hidden && !lib.cfg.hideC.containsKey(it.c) && it.effOrder().isNotEmpty()
      }
    }
    /** 任务绑定与源快照同时取得；不能用另一台的探测顺带确认歧义任务。 */
    fun capture(lib: Library, items: List<AddedCheckRecovery.Item>): Captured? = synchronized(HealthDomain.lock) {
      val bindings = items.mapNotNull { item -> resolve(lib, item)?.let { item to it } }
      val snap = HealthTransaction.capture(lib, bindings.map { it.second }.distinctBy { it.key }) ?: return null
      Captured(snap, bindings.groupBy { it.second.key }.mapValues { (_, pairs) -> pairs.map { it.first.id }.toSet() })
    }
    /** 必须在 Main/Library 协调域调用；改名按 URL 回绑，隐藏/全禁/失配留待办。 */
    fun scope(lib: Library, items: List<AddedCheckRecovery.Item>): List<Station> = items.mapNotNull { resolve(lib, it) }.distinctBy { it.key }
  }
}
