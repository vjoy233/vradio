package io.github.vjoy233.vradio.data

import io.github.vjoy233.vradio.consts.C
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import java.nio.file.Files
import java.nio.file.NoSuchFileException

/* radio.* 的唯一持久化出口。初读失败时磁盘内容未知，整进程保持只读封锁；
   不以空内存重试覆盖，也不允许把空快照当作备份导出。 */
object Store {
  private var file: File? = null
  private val mem = HashMap<String, String>()
  private var unknown = JSONObject()
  private var trusted = false

  @Synchronized
  fun init(dir: File) {
    file = File(dir, "store.json")
    mem.clear()
    unknown = JSONObject()
    trusted = false
    try {
      check(Files.readAttributes(dir.toPath(), java.nio.file.attribute.BasicFileAttributes::class.java).isDirectory) { "store 目录不可用" }
      val text = try { Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(Files.readAllBytes(file!!.toPath()))).toString() }
                 catch (e: NoSuchFileException) {
                   if (!Files.notExists(file!!.toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS)) throw e
                   trusted = true; return
                 }
      val tokener = JSONTokener(text)
      val o = tokener.nextValue() as? JSONObject ?: error("store 根节点不是对象")
      check(tokener.nextClean() == '\u0000') { "store 对象后有多余内容" }
      val loaded = HashMap<String, String>()
      for (k in o.keys()) {
        val v = o.opt(k)
        if (k !in C.KEYS) { unknown.put(k, v); continue }
        // 已知键的未知值无法安全解释或覆盖（启动重绑定会重写这些键）。
        check(v is String) { "store 已知键值不是字符串" }
        loaded[k] = v
      }
      mem.putAll(loaded)
      trusted = true
    } catch (e: Exception) {
      println("[vradio] store.json 初读失败，已禁止覆盖: $e")
    }
  }

  @Synchronized fun isTrusted(): Boolean = trusted
  @Synchronized fun get(k: String): String? = mem[k]
  @Synchronized fun set(k: String, v: String) { if (!trusted) return; mem[k] = v; persist() }
  @Synchronized fun remove(k: String) { if (!trusted) return; mem.remove(k); persist() }

  @Synchronized
  fun snapshot(): Map<String, String> {
    check(trusted) { "store 初读失败，不能导出未知数据" }
    val o = LinkedHashMap<String, String>()
    for (k in C.KEYS) mem[k]?.let { o[k] = it }
    return o
  }

  @Synchronized
  fun applyAll(data: Map<String, String>) { applyAllChecked(data) }

  @Synchronized
  fun applyAllChecked(data: Map<String, String>): Boolean {
    if (!trusted) return false
    for (k in C.KEYS) {
      val v = data[k]
      if (v != null) mem[k] = v else mem.remove(k)
    }
    return persist()
  }

  private fun persist(): Boolean {
    if (!trusted) return false
    val f = file ?: return false
    return runCatching {
      val out = JSONObject(unknown.toString())
      // 白名单外 set 只保留本进程内存语义，不覆盖或删除磁盘未知键。
      for ((k, v) in mem) if (k in C.KEYS) out.put(k, v)
      writeTextAtomic(f, out.toString())
      true
    }.getOrElse {
      println("[vradio] store.json 落盘失败（内存态仍在，下次写入重试）: $it")
      false
    }
  }
}
