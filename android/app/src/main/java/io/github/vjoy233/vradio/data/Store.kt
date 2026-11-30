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
  private const val RECEIPTS = "_androidAddedCheck"
  internal const val RECEIPT_CAP = 20000
  private var file: File? = null
  private val mem = HashMap<String, String>()
  private var unknown = JSONObject()
  private var trusted = false
  // Non-zero random-ish epoch avoids ABA across init()/directory switches; monotonic thereafter.
  private var version = System.nanoTime().let { if (it == Long.MAX_VALUE) 1L else it }
  private var healthVersion = version
  private fun canBump() = version != Long.MAX_VALUE
  private fun bumpVersion(healthChange: Boolean = true) {
    if (!canBump()) throw IllegalStateException("store version exhausted")
    version++
    if (healthChange) healthVersion = version
  }

  data class VersionedSnapshot(val data: Map<String, String>, val version: Long, val healthVersion: Long)
  enum class ApplyOutcome { SUCCESS, CONFLICT, WRITE_FAILED, NOT_INITIALIZED }
  data class ApplyResult(val outcome: ApplyOutcome, val version: Long) { val ok get() = outcome == ApplyOutcome.SUCCESS }

  @Synchronized
  fun init(dir: File) {
    if (!canBump()) return
    bumpVersion()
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

  @Synchronized
  fun set(k: String, v: String) { if (!trusted || !canBump()) return; mem[k] = v; bumpVersion(k == C.K_HEALTH || k == C.K_CFG); persist() }

  @Synchronized
  fun remove(k: String) { if (!trusted || !canBump()) return; mem.remove(k); bumpVersion(k == C.K_HEALTH || k == C.K_CFG); persist() }

  /** 单键 copy-on-write：不改变 set/remove 旧语义，调用方可观察真实落盘结果。 */
  @Synchronized
  fun setChecked(k: String, v: String): Boolean {
    if (!trusted || file == null || !canBump()) return false
    val had = mem.containsKey(k); val old = mem[k]
    mem[k] = v
    bumpVersion(k == C.K_HEALTH || k == C.K_CFG)
    if (persist()) return true
    if (had) mem[k] = old!! else mem.remove(k)
    return false
  }

  @Synchronized
  fun removeChecked(k: String): Boolean {
    if (!trusted || file == null || !canBump()) return false
    val had = mem.containsKey(k); val old = mem[k]
    mem.remove(k)
    bumpVersion(k == C.K_HEALTH || k == C.K_CFG)
    if (persist()) return true
    if (had) mem[k] = old!!
    return false
  }

  @Synchronized
  fun snapshot(): Map<String, String> { // 白名单内且存在的键（exportAll / 备份导出用）
    return snapshotLocked()
  }

  @Synchronized
  fun snapshotVersioned(): VersionedSnapshot = VersionedSnapshot(snapshotLocked(), version, healthVersion)

  @Synchronized
  fun versionIs(expected: Long): Boolean = trusted && version == expected
  @Synchronized internal fun healthVersionIs(expected: Long): Boolean = trusted && healthVersion == expected

  /** 私有操作历史不进入 snapshot/备份，所有既有写入与导入补偿经 unknown 原样保留。 */
  @Synchronized internal fun healthReceipts(): Set<String> {
    check(trusted) { "Store 不可信，无法确认历史回执" }
    return parseReceipts(unknown)
  }
  private fun parseReceipts(root: JSONObject): Set<String> {
    if (!root.has(RECEIPTS)) return emptySet()
    val o = root.getJSONObject(RECEIPTS)
    check(o.get("v") == 1) { "未知健康回执版本" }
    val a = o.getJSONArray("ids"); check(a.length() <= RECEIPT_CAP) { "健康回执超限" }
    val ids = (0 until a.length()).map { a.get(it).also { s -> check(s is String && runCatching { java.util.UUID.fromString(s).toString() == s }.getOrDefault(false)) } as String }
    check(ids.distinct().size == ids.size) { "健康回执重复" }
    return ids.toSet()
  }
  @Synchronized internal fun receiptsFor(dir: File): Set<String> {
    val target = File(dir, "store.json")
    if (file?.absoluteFile == target.absoluteFile) return healthReceipts()
    // 纯同步调用者/测试可先于 Store.init；仍须可信读取私有容量，不能忽略磁盘历史。
    return when (io.github.vjoy233.vradio.sync.SyncBarrier.probe(target)) {
      io.github.vjoy233.vradio.sync.SyncBarrier.Presence.ABSENT -> emptySet()
      io.github.vjoy233.vradio.sync.SyncBarrier.Presence.UNKNOWN -> error("无法读取健康回执容量")
      io.github.vjoy233.vradio.sync.SyncBarrier.Presence.PRESENT -> {
        check(Files.size(target.toPath()) <= 4 * 1024 * 1024) { "Store 超出恢复读取容量" }
        val tokener = JSONTokener(Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(Files.readAllBytes(target.toPath()))).toString())
        val root = tokener.nextValue() as? JSONObject ?: error("Store 根节点损坏")
        check(tokener.nextClean() == '\u0000'); parseReceipts(root)
      }
    }
  }

  /** 健康 + 回执唯一提交点：先写新对象，成功后换内存；失败/冲突不发回执。 */
  @Synchronized internal fun commitHealth(raw: String, ids: Set<String>, expected: Long): ApplyResult {
    if (!trusted || file == null) return ApplyResult(ApplyOutcome.NOT_INITIALIZED, version)
    if (healthVersion != expected) return ApplyResult(ApplyOutcome.CONFLICT, version)
    if (!canBump()) return ApplyResult(ApplyOutcome.WRITE_FAILED, version)
    require(ids.all { runCatching { java.util.UUID.fromString(it).toString() == it }.getOrDefault(false) }) { "非法健康回执 ID" }
    val receipts = healthReceipts() + ids
    if (receipts.size > RECEIPT_CAP) throw IllegalStateException("健康回执容量已满，请保留本机数据并升级后重试")
    val next = JSONObject(unknown.toString())
    if (receipts.isNotEmpty()) next.put(RECEIPTS, JSONObject().put("v", 1).put("ids", org.json.JSONArray(receipts.sorted())))
    for ((k, v) in mem) if (k in C.KEYS) next.put(k, v)
    next.put(C.K_HEALTH, raw)
    bumpVersion()
    return try {
      writeTextAtomic(file!!, next.toString())
      mem[C.K_HEALTH] = raw
      if (next.has(RECEIPTS)) unknown.put(RECEIPTS, next.get(RECEIPTS))
      ApplyResult(ApplyOutcome.SUCCESS, version)
    } catch (_: Exception) { ApplyResult(ApplyOutcome.WRITE_FAILED, version) }
  }

  private fun snapshotLocked(): Map<String, String> {
    check(trusted) { "store 初读失败，不能导出未知数据" }
    val o = LinkedHashMap<String, String>()
    for (k in C.KEYS) mem[k]?.let { o[k] = it }
    return o
  }

  @Synchronized
  fun applyAllCheckedIfVersion(data: Map<String, String>, expectedVersion: Long): ApplyResult {
    if (!trusted || file == null) return ApplyResult(ApplyOutcome.NOT_INITIALIZED, version)
    if (version != expectedVersion) return ApplyResult(ApplyOutcome.CONFLICT, version)
    if (version == Long.MAX_VALUE) return ApplyResult(ApplyOutcome.WRITE_FAILED, version)
    val old = HashMap(mem)
    for (k in C.KEYS) { val v = data[k]; if (v != null) mem[k] = v else mem.remove(k) }
    bumpVersion()
    if (persist()) return ApplyResult(ApplyOutcome.SUCCESS, version)
    mem.clear(); mem.putAll(old)
    return ApplyResult(ApplyOutcome.WRITE_FAILED, version)
  }

  @Synchronized
  fun restoreIfVersion(data: Map<String, String>, expectedVersion: Long): Boolean {
    if (!trusted || version != expectedVersion || file == null || !canBump()) return false
    val old = HashMap(mem)
    for (k in C.KEYS) { val v = data[k]; if (v != null) mem[k] = v else mem.remove(k) }
    if (persist()) { bumpVersion(); return true }
    mem.clear(); mem.putAll(old)
    return false
  }

  @Synchronized
  fun applyAll(data: Map<String, String>) { // 导入恢复（app.js importAll 同语义）：白名单键有值写入/缺键 remove
    if (!trusted || !canBump()) return
    for (k in C.KEYS) {
      val v = data[k]
      if (v != null) mem[k] = v else mem.remove(k)
    }
    bumpVersion()
    persist()
  }

  @Synchronized
  fun applyAllChecked(data: Map<String, String>): Boolean { // 备份事务专用：真实落盘失败时内存也回滚，避免假成功/半事务
    if (!trusted || file == null || !canBump()) return false                    // 未 init 或版本耗尽不得修改内存
    val old = HashMap(mem)                                          // 锁内保存完整快照（含白名单外/其他既有键）
    for (k in C.KEYS) {
      val v = data[k]
      if (v != null) mem[k] = v else mem.remove(k)
    }
    bumpVersion()
    if (persist()) return true
    mem.clear(); mem.putAll(old)                                    // 原子写失败：恢复完整内存快照
    return false
  }

  private fun persist(): Boolean { // 全量落盘：tmp+rename 原子写，进程写一半被杀不丢收藏（A3 纪律）。
    if (!trusted) return false
    val f = file ?: return false
    return runCatching {        // 单进程低频写，不做 debounce（Web 的 300ms 攒批是音量条连写护栏，安卓侧同场景写入量毫秒级）
      val out = JSONObject(unknown.toString())
      for ((k, v) in mem) if (k in C.KEYS) out.put(k, v)
      writeTextAtomic(f, out.toString())
      true
    }.getOrElse {
      println("[vradio] store.json 落盘失败（内存态仍在，下次写入重试）: $it")
      false
    }
  }
}
