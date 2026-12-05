package io.github.vjoy233.vradio.sync

import io.github.vjoy233.vradio.consts.C
import io.github.vjoy233.vradio.data.RadioTxt
import io.github.vjoy233.vradio.data.Store
import io.github.vjoy233.vradio.data.HealthDomain
import io.github.vjoy233.vradio.data.writeTextAtomic
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.attribute.BasicFileAttributes
import java.util.Base64
import java.util.UUID

/** 固定路径发布的 undo 日志；所有方法均须持有 SyncBarrier.mutex，不在网络探测期持锁。
 * prepare 保存前驱整组原字节；commit 原子换成新代际+累计待办。回退可反复中断，日志末位清理。
 * 不做 receipt GC：容量满明确拒绝新任务，旧任务和原始证据均保留。 */
internal object AddedCheckTestHook { var checkpoint: ((String) -> Unit)? = null }

internal class AddedCheckRecovery(private val dir: File,
  private val write: (File, String) -> Unit = ::writeTextAtomic,
  private val checkpoint: (String) -> Unit = { AddedCheckTestHook.checkpoint?.invoke(it) }) {
  /** category 为空只为兼容上一协议遗留日志；新任务始终记录发布时的完整 分类|台名。 */
  data class Item(val id: String, val batch: String, val name: String, val urls: List<String>,
    val category: String = "")
  data class State(val generation: String, val assets: Map<String, String?>, val items: List<Item>)
  data class Prepared(val previous: State, val generation: String, val items: List<Item>, val radioHash: String)
  companion object {
    const val FILE = "added-check-recovery.json"
    const val ITEM_CAP = 5000
    const val MAX_BYTES = 8 * 1024 * 1024
    private val ASSETS = listOf("radio.txt", "logos.txt", "radio-meta.json", "stamp.json")
    private val ROLLBACK = ASSETS + listOf("full-sync.pending", "light-update.pending", "full-sync-logo-retry", "health-scope-warning.pending")
    private val ALERT_RE = Regex("light-update-unknown-[0-9a-f-]{36}")
    private val UUID_RE = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
    private val HASH_RE = Regex("[0-9a-f]{64}")
    private fun id(s: String): String { require(UUID_RE.matches(s)) { "非法任务/代际 ID" }; return s }
    private fun hash(b: ByteArray) = java.security.MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }
  }
  private val file get() = File(dir, FILE)
  private fun alerts(): Set<String> = (dir.list() ?: throw IOException("无法列出恢复目录")).filter { ALERT_RE.matches(it) }.toSet()
  private fun bytes(f: File): ByteArray? = when (SyncBarrier.probe(f)) {
    SyncBarrier.Presence.ABSENT -> null
    SyncBarrier.Presence.UNKNOWN -> throw IOException("无法确认 ${f.name} 状态")
    SyncBarrier.Presence.PRESENT -> {
      if (!Files.readAttributes(f.toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS).isRegularFile) throw IOException("${f.name} 不是普通文件")
      if (Files.size(f.toPath()) > MAX_BYTES) throw IOException("${f.name} 超出恢复容量")
      Files.readAllBytes(f.toPath()).also { require(it.size <= MAX_BYTES) }
    }
  }
  private fun decode(b: ByteArray): String = Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(b)).toString()
  private fun obj(raw: String): JSONObject {
    val t = JSONTokener(raw); val o = t.nextValue() as? JSONObject ?: error("恢复日志不是对象")
    require(t.nextClean() == '\u0000') { "恢复日志有尾随内容" }; return o
  }
  private fun save(o: JSONObject) {
    val raw = o.toString(); require(raw.toByteArray().size <= MAX_BYTES) { "恢复日志容量已满，保留旧任务" }
    write(file, raw)
  }
  private fun digest(): Map<String, String?> = ASSETS.associateWith { bytes(File(dir, it))?.let(::hash) }
  private fun stateJson(s: State): JSONObject = JSONObject().put("generation", s.generation).put("assets", JSONObject().apply {
    for ((k, v) in s.assets) put(k, v ?: JSONObject.NULL)
  }).put("items", JSONArray().apply { for (i in s.items) put(JSONObject().put("id", i.id).put("batch", i.batch)
    .put("name", i.name).put("category", i.category).put("urls", JSONArray(i.urls))) })
  private fun parseState(o: JSONObject): State {
    val a = o.getJSONObject("assets"); require(a.keys().asSequence().toSet() == ASSETS.toSet())
    val assets = ASSETS.associateWith { k -> if (a.isNull(k)) null else a.get(k).let { require(it is String && HASH_RE.matches(it)); it as String } }
    val ar = o.getJSONArray("items"); require(ar.length() <= ITEM_CAP)
    val seen = HashSet<String>()
    val items = (0 until ar.length()).map { n ->
      val x = ar.getJSONObject(n); val itemId = id(x.getString("id")); require(seen.add(itemId)) { "重复任务 ID" }
      val us = x.getJSONArray("urls"); require(us.length() in 1..C.SRC_TOTAL_CAP)
      val urls = (0 until us.length()).map { us.get(it).let { u -> require(u is String && u.length <= 4096 && (u.startsWith("http://") || u.startsWith("https://"))); u as String } }
      val name = x.getString("name"); require(name.isNotBlank() && name.length <= 1024)
      val category = if (x.has("category")) x.getString("category") else ""  // v1 旧日志可缺省
      require(category.length <= 1024)
      Item(itemId, id(x.getString("batch")), name, urls, category)
    }
    return State(id(o.getString("generation")), assets, items)
  }
  private fun committed(s: State) = JSONObject().put("v", 1).put("phase", "committed").put("state", stateJson(s))

  fun recover(): State {
    val raw = bytes(file) ?: return State(UUID.randomUUID().toString(), digest(), emptyList()).also { HealthDomain.endPublish() }
    val o = obj(decode(raw)); require(o.get("v") == 1) { "未知恢复日志版本" }
    val s = parseState(o.getJSONObject("state"))
    when (o.getString("phase")) {
      "prepared" -> {
        val next = parseState(o.getJSONObject("next")); require(next.generation != s.generation && next.items.all { it.batch == next.generation })
        require((s.items + next.items).map { it.id }.distinct().size == s.items.size + next.items.size)
        val before = o.getJSONObject("before"); val names = before.keys().asSequence().toSet()
        require(names.containsAll(ROLLBACK) && names.all { it in ROLLBACK || ALERT_RE.matches(it) })
        // 完整校验材料后才回退，防损坏日志引发部分覆盖；资产与前驱见证逐件吻合。
        val material = names.associateWith { k -> if (before.isNull(k)) null else Base64.getDecoder().decode(before.getString(k)) }
        require(ASSETS.all { material[it]?.let(::hash) == s.assets[it] }) { "回退材料与前驱不符" }
        val texts = material.mapValues { (_, v) -> v?.let(::decode) }
        HealthDomain.beginPublish()
        for ((name, text) in texts) {
          val target = File(dir, name)
          if (text == null) { if (SyncBarrier.probe(target) != SyncBarrier.Presence.ABSENT) Files.delete(target.toPath()) }
          else write(target, text)
          checkpoint("rollback:$name")
        }
        for (name in alerts() - names) Files.delete(File(dir, name).toPath())
        require(digest() == s.assets) { "回退未完成" }
        save(committed(s)); checkpoint("rollback:committed")
      }
      "committed" -> require(digest() == s.assets) { "发布资产与见证不符，已保留恢复证据，请检查存储" }
      else -> error("未知恢复日志阶段")
    }
    HealthDomain.endPublish()
    return s
  }

  fun prepare(radio: String, keys: List<String>): Prepared {
    require(keys.size <= ITEM_CAP) { "新增体检名单超限（待办容量 $ITEM_CAP），未开始发布，旧任务已保留" }
    val old = recover(); val generation = UUID.randomUUID().toString()
    // 生产调用传完整 分类|台名；无 | 的旧调用仍按台名兼容。绝不先退化成台名集合再过滤，
    // 否则另一分类的同名台也会被误入同一批。
    val wanted = keys.distinct().map { key ->
      val cut = key.indexOf('|')
      if (cut >= 0) key.substring(0, cut) to key.substring(cut + 1) else null to key
    }
    val items = RadioTxt.parse(radio).filter { row ->
      wanted.any { (category, name) -> row.n == name && (category == null || row.c == category) }
    }.filter { it.c != ClassifyCn.EU_CAT && it.c != ClassifyCn.INTL_CAT }.map {
      Item(UUID.randomUUID().toString(), generation, it.n, it.u.take(C.SRC_TOTAL_CAP).toList(), it.c)
    }
    require(wanted.all { (category, name) -> items.any { it.name == name && (category == null || it.category == category) } }) {
      "新增体检名单无法回绑，未开始发布"
    }
    require(old.items.size + items.size <= ITEM_CAP) { "新增台待办已满（容量 $ITEM_CAP），保留旧任务，请先完成体检" }
    parseState(stateJson(State(generation, old.assets + ("radio.txt" to hashText(radio)), items)))
    val receipts = Store.receiptsFor(dir)
    require(receipts.size + old.items.count { it.id !in receipts } + items.size <= Store.RECEIPT_CAP) { "健康回执容量已满，未开始发布，旧任务已保留" }
    val before = JSONObject()
    for (k in ROLLBACK + alerts()) before.put(k, bytes(File(dir, k))?.let {
      decode(it) // 回退材料必须能无损重写，不能在改资产后才发现旧文件不可解码。
      Base64.getEncoder().encodeToString(it)
    } ?: JSONObject.NULL)
    // 新待办也先落盘；prepared 状态仅供恢复，绝不执行其中任务。
    synchronized(HealthDomain.lock) {
      save(JSONObject().put("v", 1).put("phase", "prepared").put("state", stateJson(old))
        .put("next", stateJson(State(generation, old.assets + ("radio.txt" to hashText(radio)), items))).put("before", before))
      HealthDomain.beginPublish()
    }
    SyncBarrier.generation.incrementAndGet()
    checkpoint("prepared")
    return Prepared(old, generation, items, hashText(radio))
  }

  fun commit(p: Prepared): State {
    val o = obj(decode(bytes(file) ?: error("发布日志缺失")))
    require(o.getString("phase") == "prepared" && o.getJSONObject("next").getString("generation") == p.generation)
    require(parseState(o.getJSONObject("state")) == p.previous)
    require(parseState(o.getJSONObject("next")) == State(p.generation, p.previous.assets + ("radio.txt" to p.radioHash), p.items))
    val state = State(p.generation, digest(), p.previous.items + p.items)
    require(state.assets["radio.txt"] == p.radioHash) { "主库与 prepare 目标不符，发布尚未提交" }
    synchronized(HealthDomain.lock) { save(committed(state)); HealthDomain.endPublish() }
    checkpoint("committed")
    return state
  }

  fun cleanup(receipts: Set<String>): State {
    val s = recover(); val rest = s.items.filterNot { it.id in receipts }
    if (rest.size != s.items.size) save(committed(s.copy(items = rest)))
    if (rest.isEmpty()) HealthScopeWarning.clearOwnedLocked(dir, s.items.map { it.batch }.toSet())
    checkpoint("cleanup")
    return s.copy(items = rest)
  }
}
