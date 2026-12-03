package io.github.vjoy233.vradio.sync

import io.github.vjoy233.vradio.check.Health
import io.github.vjoy233.vradio.check.HealthTransaction
import io.github.vjoy233.vradio.check.HealthTransaction.Probe
import io.github.vjoy233.vradio.consts.C
import io.github.vjoy233.vradio.data.*
import io.github.vjoy233.vradio.model.Cfg
import io.github.vjoy233.vradio.ui.HealthOwnership
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.net.URLClassLoader
import java.nio.file.Files
import java.nio.file.StandardCopyOption.*
import java.util.UUID
import java.util.concurrent.TimeUnit

/** 使用生产 publisher/runner/Store/Library 与真实原子 rename；网络只注入离线罐头。 */
class AddedCheckRecoveryTest {
  @get:Rule val tmp = TemporaryFolder()
  @After fun reset() {
    AtomicWriteTestHook.rename = null; AtomicWriteTestHook.tempWrite = null; AtomicWriteTestHook.tempCreate = null
    AddedCheckTestHook.checkpoint = null
    if (HealthDomain.importing) HealthDomain.endImport()
    HealthDomain.endPublish()
  }
  private fun radio(name: String) = "华语音乐,#genre#\r\n$name,http://example.org/$name.mp3\r\n"
  private fun publish(dir: File, name: String, names: List<String> = listOf(name)): AddedCheckRecovery.State {
    val r = AddedCheckRecovery(dir); val p = r.prepare(radio(name), names)
    writeTextAtomic(File(dir, "radio.txt"), radio(name))
    writeTextAtomic(File(dir, "stamp.json"), JSONObject().put("generation", p.generation).toString())
    return r.commit(p)
  }
  private fun library(dir: File): Library {
    Store.init(dir)
    return Library(Store, dir, File(dir, "radio.txt").readText()).apply { reload() }
  }
  private suspend fun run(dir: File, lib: Library, verdict: Probe = Probe.DEAD,
    valid: () -> Boolean = { true }, during: suspend () -> Unit = {}): AddedCheckRunner.Result {
    val runner = AddedCheckRunner(AddedCheckRecovery(dir),
      capture = { AddedCheckRunner.capture(lib, it) },
      probe = { list -> during(); list.map { it to verdict } },
      commit = { snap, res, ids -> HealthTransaction.commit(lib, snap, res, ids) != null }, valid = valid)
    return runner.runOnce()
  }
  private fun count(lib: Library) = lib.healthMarks.values.single().n
  private fun assertFailure(f: () -> Unit) { assertTrue(runCatching(f).isFailure) }

  @Test fun 发布成功后调用方未消费结果重启仍恢复并且仅确认一次() = runBlocking {
    val dir = tmp.newFolder()
    publish(dir, "甲")
    val lib = library(dir)
    assertEquals(1, run(dir, lib).completed)
    assertEquals(1, count(lib))
    val reboot = library(dir)
    assertEquals(0, run(dir, reboot).remaining)
    assertEquals(1, count(reboot))
    assertEquals(1, Store.healthReceipts().size)
    assertFalse(Store.snapshot().keys.any { it.startsWith("_") })
    assertFalse(Backup.exportAll(reboot, "", 100).contains("_androidAddedCheck"))
  }

  @Test fun prepare前写失败保留资产和旧待办() {
    val dir = tmp.newFolder(); val old = publish(dir, "甲")
    val bytes = File(dir, AddedCheckRecovery.FILE).readBytes()
    val broken = AddedCheckRecovery(dir, write = { _, _ -> throw IOException("磁盘满") })
    assertFailure { broken.prepare(radio("乙"), listOf("乙")) }
    assertArrayEquals(bytes, File(dir, AddedCheckRecovery.FILE).readBytes())
    assertEquals(old, AddedCheckRecovery(dir).recover())
  }

  @Test fun prepare和每个资产改写后退出均回退完整前驱且保留旧队列() {
    for (changed in 0..4) {
      val dir = tmp.newFolder(); val old = publish(dir, "甲")
      val r = AddedCheckRecovery(dir); r.prepare(radio("乙"), listOf("乙"))
      val files = listOf("radio.txt", "logos.txt", "radio-meta.json", "stamp.json")
      files.take(changed).forEach { File(dir, it).writeText("半发布") }
      assertEquals(old, AddedCheckRecovery(dir).recover())
      assertEquals(radio("甲"), File(dir, "radio.txt").readText())
      assertFalse(File(dir, "logos.txt").exists())
    }
  }

  @Test fun 回退本身在每一步再次中断也能重启完成() {
    for (cut in listOf("radio.txt", "logos.txt", "radio-meta.json", "stamp.json", "full-sync.pending", "light-update.pending", "full-sync-logo-retry")) {
      val dir = tmp.newFolder(); val old = publish(dir, "甲")
      AddedCheckRecovery(dir).prepare(radio("乙"), listOf("乙"))
      File(dir, "radio.txt").writeText(radio("乙")); File(dir, "full-sync.pending").writeText("pending")
      assertFailure { AddedCheckRecovery(dir, checkpoint = { if (it == "rollback:$cut") error("退出") }).recover() }
      assertEquals(old, AddedCheckRecovery(dir).recover())
      assertFalse(SyncBarrier.active(dir))
    }
  }

  @Test fun 连续发布同内容与ABA代际独立且旧ack不删除新任务() = runBlocking {
    val dir = tmp.newFolder()
    val a = publish(dir, "甲"); val b = publish(dir, "乙"); val c = publish(dir, "甲"); val d = publish(dir, "甲")
    assertEquals(4, setOf(a.generation, b.generation, c.generation, d.generation).size)
    assertEquals(4, d.items.size)
    val lib = library(dir)
    val snap = HealthTransaction.capture(lib, AddedCheckRunner.scope(lib, a.items))!!
    val s = snap.stations.single()
    assertNotNull(HealthTransaction.commit(lib, snap, listOf(s to Probe.DEAD), mapOf(s.key to setOf(a.items.single().id))))
    val rest = AddedCheckRecovery(dir).cleanup(Store.healthReceipts())
    assertEquals(setOf(b.items.last().id, c.items.last().id, d.items.last().id), rest.items.map { it.id }.toSet())
    assertEquals(1, count(lib))
    // 同一探测可完成当前仍匹配的两批任务，只增加一次死亡确认；旧乙仍失配保留。
    assertEquals(2, run(dir, lib).completed)
    assertEquals(2, count(lib))
    assertEquals(1, AddedCheckRecovery(dir).recover().items.size)
  }

  @Test fun 健康和receipt已提交但队列整理失败重启不重测不重复加n() = runBlocking {
    val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir)
    var probes = 0
    val runner = AddedCheckRunner(AddedCheckRecovery(dir, write = { f, t ->
      if (Store.healthReceipts().isNotEmpty()) throw IOException("队列写失败") else writeTextAtomic(f, t)
    }),
      capture = { AddedCheckRunner.capture(lib, it) },
      probe = { probes++; it.map { s -> s to Probe.DEAD } },
      commit = { snap, res, ids -> HealthTransaction.commit(lib, snap, res, ids) != null }, valid = { true })
    assertTrue(runCatching { runner.runOnce() }.isFailure)
    assertEquals(1, count(lib)); assertEquals(1, probes)
    val reboot = library(dir)
    assertEquals(0, run(dir, reboot, during = { fail("receipt 项不得重新探测") }).remaining)
    assertEquals(1, count(reboot))
  }

  @Test fun Store写失败不修改内存不发回执且重试只增加一次() = runBlocking {
    val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir)
    val before = File(dir, "store.json").readBytes()
    AtomicWriteTestHook.rename = { from, to -> if (to.name == "store.json") false else { Files.move(from.toPath(), to.toPath(), ATOMIC_MOVE, REPLACE_EXISTING); true } }
    assertEquals(1, run(dir, lib).remaining)
    assertTrue(lib.healthMarks.isEmpty()); assertTrue(Store.healthReceipts().isEmpty())
    assertArrayEquals(before, File(dir, "store.json").readBytes())
    AtomicWriteTestHook.rename = null
    assertEquals(1, run(dir, lib).completed); assertEquals(1, count(lib))
  }

  @Test fun 非健康写入不作废探测且提交保留最新值() = runBlocking {
    val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir)
    val values = mapOf(C.K_THEME to "light", C.K_VOL to "42", C.K_SONGS to "{}", C.K_RECENTS to "[]", C.K_SRCMEM to "{}")
    assertEquals(1, run(dir, lib, during = { for ((k,v) in values) Store.set(k,v) }).completed)
    assertEquals(1, count(lib)); assertEquals(1, Store.healthReceipts().size)
    Store.init(dir)
    for ((k,v) in values) assertEquals(v, Store.get(k))
  }

  @Test fun 健康与配置原文ABA仍拒绝旧结果() = runBlocking {
    for (key in listOf(C.K_HEALTH, C.K_CFG)) {
      val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir)
      val old = Store.get(key)
      assertEquals(1, run(dir, lib, during = {
        Store.set(key, "{}"); if (old == null) Store.remove(key) else Store.set(key, old)
      }).remaining)
      assertTrue(Store.healthReceipts().isEmpty())
      assertEquals(1, run(dir, lib).completed)
    }
  }

  @Test fun 手动和开机共用事务允许换歌但拒绝健康冲突() {
    for (manual in listOf(false, true)) for (conflict in listOf(false, true)) {
      val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir)
      val ownership = HealthOwnership()
      val owner = if (manual) { ownership.requestManual(); ownership.tryManual()!! } else ownership.tryBackground()!!
      val snap = HealthTransaction.capture(lib, listOf(lib.stations.first()))!!
      Store.set(if (conflict) C.K_HEALTH else C.K_SONGS, "{}")
      val result = if (manual) HealthTransaction.commit(lib, snap, snap.stations.map { it to Probe.DEAD })
        else ownership.applyBackground(owner) { HealthTransaction.commit(lib, snap, snap.stations.map { it to Probe.DEAD }) }
      assertEquals(!conflict, result != null)
      if (manual) ownership.finishManual(owner) else ownership.release(owner)
    }
  }

  @Test fun 非空健康导入收尾完成回绑后允许体检() = runBlocking {
    val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir)
    val now = System.currentTimeMillis()
    val marks = """{"旧分类|旧名":{"u":["http://old.example.org/gone.mp3","http://example.org/甲.mp3"],"t":$now,"t0":$now,"n":2,"perm":0},"旧|孤儿":{"u":[],"t":1,"t0":1,"n":1,"perm":0}}"""
    HealthDomain.beginImport()
    Store.applyAllChecked(mapOf(C.K_HEALTH to marks))
    lib.reloadStore(); lib.reload()
    assertNull(HealthTransaction.capture(lib, lib.stations))
    HealthDomain.endImport(); lib.reload()
    assertEquals(setOf("华语音乐|甲"), lib.healthMarks.keys)
    assertEquals(listOf("http://example.org/甲.mp3"), lib.healthMarks.values.single().u)
    assertEquals(lib.healthMarks, Health.normalize(Store.get(C.K_HEALTH)))
    assertEquals(1, run(dir, lib).completed)
    assertEquals(3, count(lib))
  }

  @Test fun cfg源变化与reload和rebind分别使在飞结果失效() = runBlocking {
    for (action in listOf("cfg", "reload", "rebind", "reloadStore", "text")) {
      val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir)
      assertEquals(action, 1, run(dir, lib, during = {
        when (action) {
          "cfg" -> { lib.cfg = Cfg(srcDisabled = mapOf(lib.stations.first().u0 to listOf(lib.stations.first().u0))); lib.reapplyCfg() }
          "reload" -> lib.reload()
          "rebind" -> lib.rebind()
          "reloadStore" -> lib.reloadStore()
          else -> lib.mainText += "\r\n"
        }
      }).remaining)
      assertTrue(Store.healthReceipts().isEmpty()); assertTrue(lib.healthMarks.isEmpty())
    }
  }

  @Test fun 手动抢占和取消保留待办() = runBlocking {
    val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir)
    val ownership = HealthOwnership(); val token = ownership.tryBackground()!!
    assertEquals(1, run(dir, lib, valid = { ownership.backgroundIsValid(token) }, during = { ownership.requestManual() }).remaining)
    ownership.release(token); ownership.finishManual(null)
    assertTrue(Store.healthReceipts().isEmpty())
    val job = async { run(dir, lib, during = { throw CancellationException("退出") }) }
    assertTrue(runCatching { job.await() }.exceptionOrNull() is CancellationException)
    assertEquals(1, AddedCheckRecovery(dir).recover().items.size)
    assertEquals(1, run(dir, lib).completed)
  }

  @Test fun NET隐藏全禁和失配均不确认而恢复后可继续() = runBlocking {
    for (reason in listOf("NET", "hidden", "disabled", "missing", "hiddenCat")) {
      val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir); val s = lib.stations.first()
      when (reason) {
        "hidden" -> { lib.cfg = Cfg(hideS = mapOf(s.u0 to true)); lib.reapplyCfg() }
        "disabled" -> { lib.cfg = Cfg(srcDisabled = mapOf(s.u0 to s.u)); lib.reapplyCfg() }
        "missing" -> { lib.mainText = ""; lib.reload() }
        "hiddenCat" -> { lib.cfg = Cfg(hideC = mapOf(s.c to true)); lib.reapplyCfg() }
      }
      assertEquals(reason, 1, run(dir, lib, if (reason == "NET") Probe.NET else Probe.DEAD).remaining)
      assertTrue(Store.healthReceipts().isEmpty()); assertTrue(lib.healthMarks.isEmpty())
      lib.cfg = Cfg(); lib.mainText = radio("甲"); lib.reload()
      assertEquals(1, run(dir, lib).completed)
    }
  }

  @Test fun 共享URL歧义任务不会被另一唯一匹配台的探测顺带确认() = runBlocking {
    val dir = tmp.newFolder(); val text = radio("甲") + "乙,http://example.org/乙.mp3\r\n"
    val recovery = AddedCheckRecovery(dir); val p = recovery.prepare(text, listOf("甲", "乙"))
    File(dir, "radio.txt").writeText(text); recovery.commit(p)
    // 模拟上一协议日志：无 category，只能按 URL 回绑；共享源仍须保持歧义。
    val journal = File(dir, AddedCheckRecovery.FILE); val root = JSONObject(journal.readText())
    val items = root.getJSONObject("state").getJSONArray("items")
    for (i in 0 until items.length()) items.getJSONObject(i).remove("category")
    journal.writeText(root.toString())
    val lib = library(dir)
    lib.cfg = Cfg(srcs = mapOf("http://example.org/乙.mp3" to listOf("http://example.org/甲.mp3")))
    lib.reapplyCfg()
    assertEquals(AddedCheckRunner.Result(1, 1), run(dir, lib))
    assertEquals("甲", recovery.recover().items.single().name)
    assertEquals(1, lib.healthMarks.values.single().n)
    lib.cfg = Cfg(); lib.reapplyCfg()
    assertEquals(AddedCheckRunner.Result(0, 1), run(dir, lib))
  }

  @Test fun 完整分类键优先消解共享URL歧义() = runBlocking {
    val dir = tmp.newFolder()
    val text = "甲类,#genre#\r\n同名台,http://example.org/shared.mp3\r\n" +
      "乙类,#genre#\r\n同名台,http://example.org/shared.mp3\r\n"
    val recovery = AddedCheckRecovery(dir); val p = recovery.prepare(text, listOf("乙类|同名台"))
    File(dir, "radio.txt").writeText(text); recovery.commit(p)
    val lib = library(dir)
    val captured = AddedCheckRunner.capture(lib, recovery.recover().items)!!
    assertEquals("乙类|同名台", captured.health.stations.single().key)
    assertEquals(setOf("乙类|同名台"), captured.ids.keys)
  }

  @Test fun 部分NET只确认有判据项目其余留待办() = runBlocking {
    val dir = tmp.newFolder(); val text = radio("甲") + "乙,http://example.org/乙.mp3\r\n"
    val recovery = AddedCheckRecovery(dir); val p = recovery.prepare(text, listOf("甲", "乙"))
    File(dir, "radio.txt").writeText(text); recovery.commit(p)
    val lib = library(dir)
    val runner = AddedCheckRunner(recovery,
      capture = { AddedCheckRunner.capture(lib, it) },
      probe = { it.map { s -> s to if (s.n == "甲") Probe.DEAD else Probe.NET } },
      commit = { snap, res, ids -> HealthTransaction.commit(lib, snap, res, ids) != null }, valid = { true })
    assertEquals(AddedCheckRunner.Result(1, 1), runner.runOnce())
    assertEquals("乙", recovery.recover().items.single().name)
  }

  @Test fun 导入及补偿保留历史receipt不重放已完成结果未完成项重新探测() = runBlocking {
    val dir = tmp.newFolder(); val first = publish(dir, "甲"); val lib = library(dir)
    run(dir, lib)
    val oldHealth = Store.snapshotVersioned()
    publish(dir, "甲"); lib.reload()
    assertEquals(1, run(dir, lib, during = {
      assertTrue(HealthDomain.beginImport())
      try {
        assertTrue(Store.applyAllChecked(mapOf(C.K_HEALTH to "{}")))
        lib.reloadStore(); lib.reload()
      } finally { HealthDomain.endImport() }
    }).remaining)
    assertTrue(lib.healthMarks.isEmpty())
    assertTrue(first.items.single().id in Store.healthReceipts())
    assertEquals(1, run(dir, lib).completed); assertEquals(1, count(lib))
    val receipts = Store.healthReceipts()
    val v = Store.snapshotVersioned().version
    assertTrue(Store.restoreIfVersion(oldHealth.data, v))
    lib.reloadStore(); lib.reload()
    assertEquals(receipts, Store.healthReceipts())
    assertEquals(0, run(dir, lib, during = { fail("历史回执不得因补偿消失") }).remaining)
  }

  @Test fun 导入窗口禁止Library旧缓存写健康且失败后也作废旧探测() = runBlocking {
    val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir)
    val snap = HealthTransaction.capture(lib, listOf(lib.stations.first()))!!
    assertTrue(HealthDomain.beginImport())
    try {
      Store.applyAllChecked(mapOf(C.K_HEALTH to "{}"))
      lib.healthMarks["旧|台"] = io.github.vjoy233.vradio.model.HealthEntry(listOf("http://old"), System.currentTimeMillis(), 1, 2, 0)
      lib.saveHealth()
      assertEquals("{}", Store.get(C.K_HEALTH))
      assertNull(HealthTransaction.capture(lib, lib.stations))
      assertNull(HealthTransaction.commit(lib, snap, listOf(snap.stations.single() to Probe.DEAD)))
      lib.reloadStore(); lib.reload()
    } finally { HealthDomain.endImport() }
    assertNull(HealthTransaction.commit(lib, snap, listOf(snap.stations.single() to Probe.DEAD)))
    assertEquals(1, run(dir, lib).completed)
  }

  @Test fun 真实备份事务成功失败及补偿失败均保留receipt并使旧快照失效() = runBlocking {
    for (failure in listOf("none", "my", "rollback")) {
      val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir); run(dir, lib)
      val receipt = Store.healthReceipts()
      publish(dir, "甲"); lib.reload()
      val snapshot = HealthTransaction.capture(lib, listOf(lib.stations.first()))!!
      val my = MyRadio(dir); val old = Store.snapshotVersioned(); var version = old.version
      assertTrue(HealthDomain.beginImport())
      try {
        val imported = mapOf(C.K_HEALTH to "{}")
        val lines = listOf("个人,#genre#", "备份台,http://example.org/import.mp3")
        val err = my.withImportSnapshot(lines) { before ->
          Backup.commitImport(imported, lines, null, Backup.ImportIO(
            applyStore = { Store.applyAllCheckedIfVersion(imported, old.version).let { r -> if (r.ok) version = r.version; r.ok } },
            rollbackStore = { failure != "rollback" && Store.restoreIfVersion(old.data, version) },
            applyMy = { failure == "none" && my.replace(lines.joinToString("\n")) },
            rollbackMy = { before == null || runCatching { my.restoreImport(before); true }.getOrDefault(false) },
            applyQuality = { true }, rollbackQuality = { true }))
        }
        if (failure == "none") assertNull(err) else assertNotNull(err)
        lib.myText = my.readText(); lib.reloadStore(); lib.reload()
      } finally { HealthDomain.endImport() }
      assertEquals(receipt, Store.healthReceipts())
      assertNull(HealthTransaction.commit(lib, snapshot, listOf(snapshot.stations.single() to Probe.DEAD)))
      assertEquals(1, run(dir, lib).completed)
      assertEquals(if (failure == "my") 2 else 1, count(lib))
      Store.init(dir)
      assertTrue(Store.healthReceipts().containsAll(receipt))
    }
  }

  @Test fun 第二Library实例旧缓存回绑不会覆盖已提交健康() = runBlocking {
    val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir)
    val stale = Library(Store, dir, radio("甲")).apply { reloadReadOnly() }
    run(dir, lib)
    stale.rebind()
    assertEquals(1, Health.normalize(Store.get(C.K_HEALTH)).values.single().n)
    assertEquals(1, Store.healthReceipts().size)
  }

  @Test fun 损坏未知版本重复ID和资产漂移保留证据并拒绝发布() {
    for (corrupt in listOf("json", "version", "duplicate", "drift", "rollback")) {
      val dir = tmp.newFolder(); publish(dir, "甲")
      val f = File(dir, AddedCheckRecovery.FILE)
      val o = JSONObject(f.readText())
      when (corrupt) {
        "json" -> f.writeText("{损坏")
        "version" -> f.writeText(o.put("v", 2).toString())
        "duplicate" -> { val a = o.getJSONObject("state").getJSONArray("items"); a.put(a.get(0)); f.writeText(o.toString()) }
        "drift" -> File(dir, "radio.txt").writeText(radio("乙"))
        "rollback" -> {
          AddedCheckRecovery(dir).prepare(radio("乙"), listOf("乙"))
          val p = JSONObject(f.readText()); p.getJSONObject("before").put("radio.txt", "eA=="); f.writeText(p.toString())
        }
      }
      val before = f.readBytes(); val radio = File(dir, "radio.txt").readBytes()
      assertFailure { AddedCheckRecovery(dir).recover() }
      assertFailure { AddedCheckRecovery(dir).prepare(radio("丙"), listOf("丙")) }
      assertArrayEquals(before, f.readBytes()); assertArrayEquals(radio, File(dir, "radio.txt").readBytes())
    }
  }

  @Test fun 队列与回执容量明确拒绝不裁历史空批可发布() {
    val dir = tmp.newFolder(); publish(dir, "甲")
    val f = File(dir, AddedCheckRecovery.FILE); val o = JSONObject(f.readText()); val s = o.getJSONObject("state")
    val first = s.getJSONArray("items").getJSONObject(0)
    val items = JSONArray()
    repeat(AddedCheckRecovery.ITEM_CAP) { items.put(JSONObject(first.toString()).put("id", UUID.randomUUID().toString())) }
    s.put("items", items); f.writeText(o.toString()); val before = f.readBytes()
    assertFailure { AddedCheckRecovery(dir).prepare(radio("乙"), listOf("乙")) }
    assertArrayEquals(before, f.readBytes())
    val full = tmp.newFolder()
    val ids = JSONArray(); repeat(Store.RECEIPT_CAP) { ids.put(UUID.randomUUID().toString()) }
    File(full, "store.json").writeText(JSONObject().put("_androidAddedCheck", JSONObject().put("v", 1).put("ids", ids)).toString())
    assertFailure { publish(full, "甲") }
    assertFalse(File(full, "radio.txt").exists())
    assertTrue(publish(full, "甲", emptyList()).items.isEmpty())
  }

  @Test fun 未知私有回执阻止健康提交并保留原字节() = runBlocking {
    val dir = tmp.newFolder(); publish(dir, "甲")
    File(dir, "store.json").writeText("""{"_androidAddedCheck":{"v":99,"ids":[]}}""")
    val lib = library(dir); val before = File(dir, "store.json").readBytes()
    assertTrue(runCatching { run(dir, lib) }.isFailure)
    assertArrayEquals(before, File(dir, "store.json").readBytes())
  }

  @Test fun 真实轻更新publisher在返回结果前已持久保存新增任务() = runBlocking {
    val dir = tmp.newFolder()
    val light = LightUpdate(Gh(AddedCheckCrashChild.http(), 0), dir)
    assertNotNull(light.applyForTest(""))
    val state = AddedCheckRecovery(dir).recover()
    assertEquals(listOf("新增"), state.items.map { it.name })
    val lib = library(dir)
    assertEquals(1, run(dir, lib).completed)
  }

  @Test fun 发布见证落盘失败即使资产写完也不能执行新任务() = runBlocking {
    val dir = tmp.newFolder(); val old = publish(dir, "旧")
    AtomicWriteTestHook.rename = { from, to ->
      if (to.name == AddedCheckRecovery.FILE && JSONObject(from.readText()).getString("phase") == "committed") false
      else { Files.move(from.toPath(), to.toPath(), ATOMIC_MOVE, REPLACE_EXISTING); true }
    }
    val light = LightUpdate(Gh(AddedCheckCrashChild.http(), 0), dir)
    assertNull(light.applyForTest(radio("旧")))
    assertTrue(light.lastFailWhy.contains("发布见证"))
    AtomicWriteTestHook.rename = null
    assertEquals(old, AddedCheckRecovery(dir).recover())
    assertEquals(radio("旧"), light.assets().radio)
  }

  @Test fun 全量同步publisher提交累计待办且stamp失败能恢复旧屏障与任务() = runBlocking {
    for (failStamp in listOf(false, true)) {
      val dir = tmp.newFolder()
      val oldText = radio("甲") + (0..798).joinToString("\r\n") { "音乐$it,http://example.org/m$it.mp3" } + "\r\n"
      val newText = oldText + "新增音乐,http://example.org/new.mp3\r\n"
      val recovery = AddedCheckRecovery(dir); val p = recovery.prepare(oldText, listOf("甲"))
      File(dir, "radio.txt").writeText(oldText); val old = recovery.commit(p)
      val http = object : HttpText {
        override suspend fun get(url: String, timeoutMs: Long, maxBytes: Long, headers: Map<String, String>): String? = if (url.endsWith("/contents/radio.txt")) newText else null
      }
      val raw = object : io.github.vjoy233.vradio.check.RawHttp {
        override suspend fun get(url: String, timeoutMs: Long, maxBytes: Long, headers: Map<String, String>): io.github.vjoy233.vradio.check.RawHttp.Resp? = null
      }
      if (failStamp) AtomicWriteTestHook.rename = { from, to ->
        if (to.name == "stamp.json") false else { Files.move(from.toPath(), to.toPath(), ATOMIC_MOVE, REPLACE_EXISTING); true }
      }
      val result = runCatching { SyncEngine(Gh(http, 0), io.github.vjoy233.vradio.check.CheckStream(raw), dir).run(oldText) }
      AtomicWriteTestHook.rename = null
      if (failStamp) {
        assertTrue(result.isFailure); assertEquals(old, recovery.recover())
        assertEquals(oldText, File(dir, "radio.txt").readText()); assertFalse(SyncBarrier.active(dir))
      } else {
        assertTrue(result.getOrThrow().ok)
        assertEquals(listOf("新增音乐"), result.getOrThrow().addedCheck)
        assertEquals(setOf("甲", "新增音乐"), recovery.recover().items.map { it.name }.toSet())
        assertFalse(SyncBarrier.active(dir))
        assertEquals(2, run(dir, library(dir)).completed)
      }
    }
  }

  @Test fun 发布进行中及新发布尚未刷新Library时不能提交旧探测() = runBlocking {
    val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir)
    val snap = HealthTransaction.capture(lib, listOf(lib.stations.first()))!!
    val r = AddedCheckRecovery(dir); val p = r.prepare(radio("乙"), listOf("乙"))
    assertNull(HealthTransaction.capture(lib, lib.stations))
    assertNull(HealthTransaction.commit(lib, snap, listOf(snap.stations.single() to Probe.DEAD)))
    File(dir, "radio.txt").writeText(radio("乙")); r.commit(p)
    assertNull(HealthTransaction.capture(lib, lib.stations))
    assertTrue(Store.healthReceipts().isEmpty()); assertTrue(lib.healthMarks.isEmpty())
    lib.mainText = radio("乙"); lib.reload()
    assertEquals(AddedCheckRunner.Result(1, 1), run(dir, lib))
  }

  @Test fun 部分源NET保留任务启用源全死才确认且成功源优先() = runBlocking {
    val s = io.github.vjoy233.vradio.model.Station("音乐", "甲", mutableListOf("http://a", "http://b"))
    fun verdict(code: io.github.vjoy233.vradio.check.CheckStream.Verdict.Code) = io.github.vjoy233.vradio.check.CheckStream.Verdict(
      code == io.github.vjoy233.vradio.check.CheckStream.Verdict.Code.OK, 0, false, "", code, 0, "", 1, 1)
    val net = io.github.vjoy233.vradio.check.CheckStream.Verdict.Code.NETWORK
    val dead = io.github.vjoy233.vradio.check.CheckStream.Verdict.Code.HTTP
    val ok = io.github.vjoy233.vradio.check.CheckStream.Verdict.Code.OK
    assertEquals(Probe.NET, io.github.vjoy233.vradio.check.probeHealth(s, { verdict(if (it == "http://a") net else dead) }))
    assertEquals(Probe.OK, io.github.vjoy233.vradio.check.probeHealth(s, { verdict(if (it == "http://a") net else ok) }))
    assertEquals(Probe.DEAD, io.github.vjoy233.vradio.check.probeHealth(s, { verdict(dead) }))
    s.dis = setOf(0, 1)
    assertEquals(Probe.NET, io.github.vjoy233.vradio.check.probeHealth(s, { fail("禁用源不测"); verdict(ok) }))
    val many = io.github.vjoy233.vradio.model.Station("音乐", "乙", (1..6).map { "http://source/$it" }.toMutableList())
    assertEquals(Probe.OK, io.github.vjoy233.vradio.check.probeHealth(many, { verdict(if (it.endsWith("/5")) ok else dead) }))
    assertEquals(Probe.NET, io.github.vjoy233.vradio.check.probeHealth(many, { verdict(if (it.endsWith("/6")) net else dead) }))
    assertEquals(Probe.DEAD, io.github.vjoy233.vradio.check.probeHealth(many, { verdict(dead) }))
    val recorded = ArrayList<String>()
    val multi = io.github.vjoy233.vradio.model.Station("音乐", "丙", mutableListOf("http://a", "http://b"))
    assertEquals(Probe.OK, io.github.vjoy233.vradio.check.probeHealth(multi, {
      if (it == "http://a") error("单源异常")
      verdict(ok)
    }, { u, v -> recorded.add("$u:${v.code}") }))
    assertEquals(listOf("http://a:NETWORK", "http://b:OK"), recorded)
    assertEquals(Probe.NET, io.github.vjoy233.vradio.check.probeHealth(multi, { error("全部异常") }))
    var cancelled: Throwable? = null
    try { io.github.vjoy233.vradio.check.probeHealth(multi, { throw CancellationException("取消") }) }
    catch (e: CancellationException) { cancelled = e }
    assertTrue(cancelled is CancellationException)
  }

  @Test fun 健康写失败及初读不可信仍可装配且不会泄漏未提交缓存() {
    val dir = tmp.newFolder(); publish(dir, "甲"); val lib = library(dir)
    val original = File(dir, "store.json").readBytes()
    val s = lib.stations.first { it.n == "甲" }
    Health.onDead(lib.healthMarks, s.key, s.u, System.currentTimeMillis())
    AtomicWriteTestHook.rename = { _, _ -> false }
    lib.saveHealth()
    assertTrue(lib.healthMarks.isEmpty()); assertNull(s.health)
    lib.reload()
    assertTrue(lib.stations.any { it.n == "甲" })
    assertArrayEquals(original, File(dir, "store.json").readBytes())
    AtomicWriteTestHook.rename = null
    File(dir, "store.json").writeText("{损坏")
    Store.init(dir); assertFalse(Store.isTrusted())
    val readOnly = Library(Store, dir, radio("甲")).apply { reload() }
    assertTrue(readOnly.stations.any { it.n == "甲" })
    assertNull(HealthTransaction.capture(readOnly, readOnly.stations))
    assertEquals("{损坏", File(dir, "store.json").readText())
  }

  @Test fun 真实子进程强退在发布各切点重启恢复完整前驱() {
    for (cut in listOf("prepared", "radio.txt", "logos.txt", "radio-meta.json", "stamp.json", "committed")) {
      val dir = tmp.newFolder(); val old = publish(dir, "旧")
      child(dir, "publish", cut)
      val recovered = AddedCheckRecovery(dir).recover()
      if (cut == "committed") {
        assertNotEquals(old.generation, recovered.generation)
        assertEquals(2, recovered.items.size)
        assertEquals(AddedCheckCrashChild.RADIO, File(dir, "radio.txt").readText())
      } else {
        assertEquals(old, recovered)
        assertEquals(radio("旧"), File(dir, "radio.txt").readText())
      }
    }
  }

  @Test fun 真实子进程health与receipt后强退重启无需重测且n至多一次() = runBlocking {
    val dir = tmp.newFolder(); publish(dir, "甲")
    child(dir, "health", "store.json")
    val lib = library(dir)
    assertEquals(1, count(lib))
    assertEquals(0, run(dir, lib, during = { fail("不应再次探测") }).remaining)
    assertEquals(1, count(lib))
  }

  @Test fun 端内同步真实子进程各写点强退可恢复() {
    for (cut in listOf("prepared", "radio.txt", "stamp.json", "committed")) {
      val dir = tmp.newFolder(); val recovery = AddedCheckRecovery(dir)
      val p = recovery.prepare(AddedCheckCrashChild.FULL_OLD, listOf("旧"))
      File(dir, "radio.txt").writeText(AddedCheckCrashChild.FULL_OLD); val old = recovery.commit(p)
      child(dir, "fullPublish", cut)
      val next = recovery.recover()
      if (cut == "committed") {
        assertNotEquals(old.generation, next.generation)
        assertEquals(setOf("旧", "新增音乐"), next.items.map { it.name }.toSet())
      } else {
        assertEquals(old, next); assertEquals(AddedCheckCrashChild.FULL_OLD, File(dir, "radio.txt").readText())
      }
      assertFalse(HealthDomain.publishing)
    }
  }

  @Test fun 健康最终落盘点再次核验版本且不覆盖新健康值() {
    val dir = tmp.newFolder(); publish(dir, "甲"); library(dir)
    val before = Store.snapshotVersioned()
    Store.set(C.K_HEALTH, "{}")
    val bytes = File(dir, "store.json").readBytes()
    assertEquals(Store.ApplyOutcome.CONFLICT, Store.commitHealth("{}", setOf(UUID.randomUUID().toString()), before.healthVersion).outcome)
    assertArrayEquals(bytes, File(dir, "store.json").readBytes()); assertTrue(Store.healthReceipts().isEmpty())
  }

  @Test fun 完成队列只清本协议同批告警() = runBlocking {
    val dir = tmp.newFolder(); val state = publish(dir, "甲")
    HealthScopeWarning.markLocked(dir, state.generation)
    assertEquals(1, run(dir, library(dir)).completed)
    assertNull(HealthScopeWarning.snapshot(dir).token)
    val later = publish(dir, "乙")
    HealthScopeWarning.markLocked(dir, UUID.randomUUID().toString())
    assertEquals(1, run(dir, library(dir)).completed)
    assertNotNull(HealthScopeWarning.snapshot(dir).token)
    assertTrue(later.items.isNotEmpty())
  }
  @Test fun 五百零一项跨重启分轮执行不丢任务() = runBlocking {
    val dir = tmp.newFolder(); val text = "华语音乐,#genre#\r\n" + (1..501).joinToString("\r\n") { "新增$it,http://example.org/$it.mp3" } + "\r\n"
    val recovery = AddedCheckRecovery(dir)
    val prepared = recovery.prepare(text, (1..501).map { "新增$it" })
    File(dir, "radio.txt").writeText(text); recovery.commit(prepared)
    assertEquals(AddedCheckRunner.Result(469, 32), run(dir, library(dir)))
    assertEquals(AddedCheckRunner.Result(437, 32), run(dir, library(dir)))
    assertEquals(64, Store.healthReceipts().size)
    assertEquals(437, recovery.recover().items.size)
  }

  private fun child(dir: File, mode: String, cut: String) {
    val urls = LinkedHashSet<String>()
    var loader: ClassLoader? = javaClass.classLoader
    while (loader != null) {
      if (loader is URLClassLoader) loader.urLs.filter { it.protocol == "file" }.forEach { urls.add(File(it.toURI()).path) }
      loader = loader.parent
    }
    urls.addAll(System.getProperty("java.class.path")!!.split(File.pathSeparator))
    val output = File(dir, "child.log")
    val exe = File(System.getProperty("java.home")!!, "bin/" + if (System.getProperty("os.name")!!.startsWith("Windows")) "java.exe" else "java")
    val p = ProcessBuilder(exe.path, "-cp", urls.joinToString(File.pathSeparator), AddedCheckCrashChild::class.java.name, dir.path, mode, cut)
      .redirectErrorStream(true).redirectOutput(output).start()
    if (!p.waitFor(25, TimeUnit.SECONDS)) { p.destroyForcibly(); fail("子进程超时：${output.readText()}") }
    assertEquals(output.readText(), 73, p.exitValue())
  }
}

/** 由真实新 JVM 执行；halt 跳过 finally/协程清理，模拟进程被系统回收。 */
object AddedCheckCrashChild {
  const val RADIO = "华语音乐,#genre#\r\n新增,http://example.org/very-long-radio-source-for-offline-fixture-only/added-stream.mp3\r\n"
  val FULL_OLD = "华语音乐,#genre#\r\n旧,http://example.org/old.mp3\r\n" + (1..799).joinToString("\r\n") { "音乐$it,http://example.org/m$it.mp3" } + "\r\n"
  fun http() = object : HttpText {
    override suspend fun get(url: String, timeoutMs: Long, maxBytes: Long, headers: Map<String, String>): String? = when {
      url.contains("commits?") -> """[{"sha":"${"a".repeat(40)}","commit":{"committer":{"date":"2026-11-30T00:00:00Z"}}}]"""
      url.substringBefore('?').endsWith("/radio.txt") -> RADIO
      url.substringBefore('?').endsWith("/logos.txt") -> "#".repeat(120)
      url.substringBefore('?').endsWith("/radio-meta.json") -> JSONObject().put("v", 1).put("generatedAt", 1).put("stations", JSONObject()).put("padding", "x".repeat(120)).toString()
      else -> null
    }
  }
  @JvmStatic fun main(args: Array<String>): Unit = runBlocking {
    val dir = File(args[0]); val mode = args[1]; val cut = args[2]
    if (mode == "publish" || mode == "fullPublish") {
      AddedCheckTestHook.checkpoint = { if (it == cut) Runtime.getRuntime().halt(73) }
      AtomicWriteTestHook.rename = { from, to ->
        Files.move(from.toPath(), to.toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
        if (to.name == cut) Runtime.getRuntime().halt(73)
        true
      }
      if (mode == "publish") LightUpdate(Gh(http(), 0), dir).applyForTest(File(dir, "radio.txt").readText())
      else {
        val upstream = object : HttpText {
          override suspend fun get(url: String, timeoutMs: Long, maxBytes: Long, headers: Map<String, String>): String? =
            if (url.contains("/repos/gaotianliuyun/gao/contents/radio.txt")) FULL_OLD + "新增音乐,http://example.org/new.mp3\r\n" else null
        }
        val raw = object : io.github.vjoy233.vradio.check.RawHttp {
          override suspend fun get(url: String, timeoutMs: Long, maxBytes: Long, headers: Map<String, String>): io.github.vjoy233.vradio.check.RawHttp.Resp? = null
        }
        SyncEngine(Gh(upstream, 0), io.github.vjoy233.vradio.check.CheckStream(raw), dir).run(FULL_OLD)
      }
    } else {
      Store.init(dir)
      val lib = Library(Store, dir, File(dir, "radio.txt").readText()).apply { reload() }
      val recovery = AddedCheckRecovery(dir)
      val items = recovery.recover().items
      val snap = HealthTransaction.capture(lib, AddedCheckRunner.scope(lib, items))!!
      AtomicWriteTestHook.rename = { from, to ->
        Files.move(from.toPath(), to.toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
        if (to.name == "store.json") Runtime.getRuntime().halt(73)
        true
      }
      HealthTransaction.commit(lib, snap, snap.stations.map { it to Probe.DEAD }, snap.stations.associate { it.key to items.map { i -> i.id }.toSet() })
    }
    error("未触达故障切点：$mode/$cut")
  }
}
