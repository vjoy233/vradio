package io.github.vjoy233.vradio.sync

import io.github.vjoy233.vradio.data.writeTextAtomic
import java.io.File
import java.io.IOException
import kotlinx.coroutines.sync.Mutex

/** 端内同步写入前持久封锁轻更新；中断后重新执行端内同步可完成并解除屏障。 */
internal object SyncBarrier {
  // 所有实例共用，覆盖网络下载与整个落盘过程，防检查屏障后交错写入。
  val mutex = Mutex()
  val generation = java.util.concurrent.atomic.AtomicLong()
  fun active(dir: File): Boolean = File(dir, "full-sync.pending").exists()
  fun begin(dir: File) {
    generation.incrementAndGet()
    val marker = File(dir, "full-sync.pending")
    if (!marker.isFile) writeTextAtomic(marker, "pending")
    if (!marker.isFile) throw IOException("端内同步屏障写入失败")
  }
  fun logoRetryPending(dir: File): Boolean = File(dir, "full-sync-logo-retry").exists()
  fun prepareLogoRetry(dir: File, logosWritten: Boolean, delete: (File) -> Boolean = { it.delete() }) {
    val retry = File(dir, "full-sync-logo-retry")
    val light = File(dir, "light-update.pending")
    if (logosWritten) {
      if (retry.exists() && (!delete(retry) || retry.exists())) throw IOException("台标待复核标记清理失败，请重试端内同步")
    } else if (light.exists() && !retry.isFile) {
      writeTextAtomic(retry, "pending")
      if (!retry.isFile) throw IOException("台标待复核标记写入失败，请重试端内同步")
    }
  }
  // 调用方须持有 mutex：先持久记录未知状态，再丢弃旧重试意图。每次新事件换 token。
  fun notice(dir: File, list: (File) -> Array<String>? = { it.list() },
             move: (File, File) -> Boolean = { from, to -> from.renameTo(to) }): String? {
    var names = runCatching { list(dir) }.getOrNull() ?: return "不可读取"
    // 旧固定文件名不能当 token（删除后重建会 ABA）；先在锁内改名成唯一身份。
    if ("full-sync-logo-retry" in names) {
      val old = File(dir, "full-sync-logo-retry")
      val target = File(dir, "light-update-unknown-${java.util.UUID.randomUUID()}")
      if (!runCatching { move(old, target) }.getOrDefault(false)) return "不可读取"
      names = runCatching { list(dir) }.getOrNull() ?: return "不可读取"
      if (target.name !in names) return "不可读取"
    }
    return names.filter { it.matches(Regex("light-update-unknown-[0-9a-f-]{36}")) }.sorted().takeIf { it.isNotEmpty() }?.joinToString(",")
  }
  fun acknowledge(dir: File, token: String, delete: (File) -> Boolean = { it.delete() }): Boolean {
    if (active(dir) || notice(dir) != token || token == "不可读取") return false
    return token.split(",").all { name ->
      val f = File(dir, name)
      runCatching { delete(f) && !f.exists() }.getOrDefault(false)
    }
  }
  fun finish(dir: File, write: (File, String) -> Unit = ::writeTextAtomic,
             delete: (File) -> Boolean = { it.delete() }) {
    val light = File(dir, "light-update.pending")
    if (light.exists()) {
      val token = java.util.UUID.randomUUID().toString()
      val alert = File(dir, "light-update-unknown-$token")
      write(alert, token)
      if (!alert.isFile || alert.readText() != token) throw IOException("未知状态告警写入失败，请重试端内同步")
    }
    if (light.exists() && (!delete(light) || light.exists())) throw IOException("旧轻更新标记清理失败，请重试端内同步")
    val barrier = File(dir, "full-sync.pending")
    if (barrier.exists() && (!delete(barrier) || barrier.exists())) throw IOException("端内同步屏障清理失败，请重试端内同步")
  }
}
