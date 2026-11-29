package io.github.vjoy233.vradio.sync

import io.github.vjoy233.vradio.data.writeTextAtomic
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.NoSuchFileException
import java.nio.file.attribute.BasicFileAttributes
import kotlinx.coroutines.sync.Mutex

/** 端内同步写入前持久封锁轻更新；调用方须持有 mutex。 */
internal object SyncBarrier {
  val mutex = Mutex()
  val generation = java.util.concurrent.atomic.AtomicLong()
  enum class Presence { ABSENT, PRESENT, UNKNOWN }

  // 不跟随链接；只有明确 ENOENT 且父目录可确认存在才认定缺失。
  fun probe(file: File, read: (File) -> BasicFileAttributes = { Files.readAttributes(it.toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS) }): Presence = try {
    read(file)
    Presence.PRESENT
  } catch (_: NoSuchFileException) {
    try {
      val parent = read(file.absoluteFile.parentFile ?: throw IOException("无父目录"))
      if (parent.isDirectory) Presence.ABSENT else Presence.UNKNOWN
    } catch (_: IOException) { Presence.UNKNOWN } catch (_: SecurityException) { Presence.UNKNOWN }
  } catch (_: IOException) { Presence.UNKNOWN } catch (_: SecurityException) { Presence.UNKNOWN }

  fun state(dir: File): Presence = probe(File(dir, "full-sync.pending"))
  // 未知也必须阻止更新，并向旧调用者保守提示可能存在屏障。
  fun active(dir: File): Boolean = state(dir) != Presence.ABSENT
  private fun regular(file: File): Boolean = try {
    Files.readAttributes(file.toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS).isRegularFile
  } catch (_: IOException) { false } catch (_: SecurityException) { false }
  private fun requireKnown(file: File, inspect: (File) -> Presence): Presence =
    inspect(file).also { if (it == Presence.UNKNOWN) throw IOException("无法确认 ${file.name} 状态，请重试端内同步") }
  private fun ensureMarker(file: File, inspect: (File) -> Presence) {
    when (requireKnown(file, inspect)) {
      Presence.ABSENT -> writeTextAtomic(file, "pending")
      Presence.PRESENT -> if (!regular(file)) throw IOException("标记不是普通文件：${file.name}")
      Presence.UNKNOWN -> throw IOException("无法确认标记状态")
    }
    if (requireKnown(file, inspect) != Presence.PRESENT || !regular(file)) throw IOException("标记写入失败：${file.name}")
  }
  fun begin(dir: File, inspect: (File) -> Presence = { probe(it) }) {
    generation.incrementAndGet()
    ensureMarker(File(dir, "full-sync.pending"), inspect)
  }
  fun logoRetryPending(dir: File): Boolean = probe(File(dir, "full-sync-logo-retry")) != Presence.ABSENT
  private fun clear(file: File, delete: (File) -> Boolean, inspect: (File) -> Presence, required: Boolean = false) {
    if (requireKnown(file, inspect) == Presence.ABSENT) {
      if (required) throw IOException("标记不存在：${file.name}")
      return
    }
    if (!regular(file)) throw IOException("标记不是普通文件：${file.name}")
    if (!delete(file) || requireKnown(file, inspect) != Presence.ABSENT) throw IOException("标记清理失败：${file.name}")
  }
  fun prepareLogoRetry(dir: File, logosWritten: Boolean, inspect: (File) -> Presence = { probe(it) }, delete: (File) -> Boolean = { it.delete() }) {
    val retry = File(dir, "full-sync-logo-retry")
    val light = File(dir, "light-update.pending")
    if (logosWritten) clear(retry, delete, inspect)
    else if (requireKnown(light, inspect) == Presence.PRESENT) {
      if (!regular(light)) throw IOException("标记不是普通文件：${light.name}")
      ensureMarker(retry, inspect)
    }
  }
  fun finish(dir: File, inspect: (File) -> Presence = { probe(it) }, delete: (File) -> Boolean = { it.delete() }) {
    val full = File(dir, "full-sync.pending")
    if (requireKnown(full, inspect) != Presence.PRESENT || !regular(full)) throw IOException("端内同步屏障不存在或不是普通文件")
    clear(File(dir, "light-update.pending"), delete, inspect)
    clear(full, delete, inspect, required = true)
  }
}
