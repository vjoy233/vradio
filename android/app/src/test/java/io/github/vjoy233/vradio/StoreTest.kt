package io.github.vjoy233.vradio

import io.github.vjoy233.vradio.consts.C
import io.github.vjoy233.vradio.data.Store
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.After
import org.junit.Test
import java.io.File
import kotlin.io.path.createTempDirectory

/* Store：白名单 round-trip / 缺键 remove / 坏 JSON 容错 / 重启（重新 init）数据仍在 */
class StoreTest {
  private lateinit var dir: File

  @Before fun setup() { dir = createTempDirectory("vradio-store").toFile(); Store.init(dir) }
  @After fun teardown() { dir.deleteRecursively() }

  @Test fun roundTrip() {
    Store.set(C.K_FAVS, "[{\"k\":\"华语音乐|台A\"}]")
    Store.set(C.K_THEME, "dark")
    assertEquals("[{\"k\":\"华语音乐|台A\"}]", Store.get(C.K_FAVS))
    assertEquals("dark", Store.get(C.K_THEME))
    assertTrue(File(dir, "store.json").exists()) // set 即落盘（tmp+rename）
    assertFalse(File(dir, "store.json.tmp").exists()) // 临时文件已改名收走
  }

  @Test fun restartPersists() { // 模拟进程重启：重新 init（换目录重载）后数据仍在
    Store.set(C.K_SONGS, "{\"http://a/1\":[{\"t\":\"歌\",\"at\":1}]}")
    Store.set(C.K_VOL, "90")
    Store.init(dir)
    assertEquals("{\"http://a/1\":[{\"t\":\"歌\",\"at\":1}]}", Store.get(C.K_SONGS))
    assertEquals("90", Store.get(C.K_VOL))
    Store.remove(C.K_VOL)
    Store.init(dir)
    assertNull(Store.get(C.K_VOL))
  }

  @Test fun snapshotFiltersWhitelist() { // 白名单内且存在的键；白名单外键不进快照
    Store.set(C.K_VIEW, "grid")
    Store.set("radio.junk", "x")
    val s = Store.snapshot()
    assertEquals("grid", s[C.K_VIEW])
    assertFalse(s.containsKey("radio.junk"))
  }

  @Test fun badInitialReadBlocksAllWritesAndSnapshot() {
    val f = File(dir, "store.json")
    val original = "{{{not json"
    f.writeText(original)
    Store.init(dir)
    assertFalse(Store.isTrusted())
    Store.set(C.K_FAVS, "[]")
    Store.remove(C.K_FAVS)
    Store.applyAll(mapOf(C.K_THEME to "dark"))
    assertFalse(Store.applyAllChecked(mapOf(C.K_THEME to "dark")))
    assertTrue(runCatching { Store.snapshot() }.isFailure)
    assertEquals(original, f.readText())
    assertNull(Store.get(C.K_FAVS))
  }

  @Test fun nonFileAndUnknownShapeBlockWrites() {
    val f = File(dir, "store.json")
    f.mkdir()
    Store.init(dir)
    assertFalse(Store.isTrusted())
    Store.set(C.K_THEME, "dark")
    assertTrue(f.isDirectory)
    f.delete()
    for (text in listOf("[]", "{\"radio.theme\":1}", "{} trailing")) {
      f.writeText(text)
      Store.init(dir)
      assertFalse(text, Store.isTrusted())
      assertFalse(Store.applyAllChecked(emptyMap()))
      assertEquals(text, f.readText())
    }
  }

  @Test fun unknownKeysSurviveMutationsAndImport() {
    val f = File(dir, "store.json")
    f.writeText("{\"future.key\":{\"a\":[1,true]},\"radio.theme\":\"dark\"}")
    Store.init(dir)
    assertTrue(Store.isTrusted())
    Store.set("future.key", "overridden in memory")
    assertEquals("overridden in memory", Store.get("future.key"))
    assertEquals(1, org.json.JSONObject(f.readText()).getJSONObject("future.key").getJSONArray("a").getInt(0))
    Store.remove("future.key")
    assertNull(Store.get("future.key"))
    assertEquals(1, org.json.JSONObject(f.readText()).getJSONObject("future.key").getJSONArray("a").getInt(0))
    Store.set(C.K_THEME, "light")
    Store.remove(C.K_THEME)
    assertTrue(Store.applyAllChecked(mapOf(C.K_VOL to "80")))
    val o = org.json.JSONObject(f.readText())
    assertEquals(1, o.getJSONObject("future.key").getJSONArray("a").getInt(0))
    assertEquals("80", o.getString(C.K_VOL))
  }

  @Test fun applyAllRemovesMissingKeys() { // 导入语义：白名单键有值写入/缺键 remove；白名单外键忽略
    Store.set(C.K_FAVS, "[\"x\"]")
    Store.set(C.K_THEME, "dark")
    Store.applyAll(mapOf(C.K_THEME to "light", "radio.junk" to "y"))
    assertEquals("light", Store.get(C.K_THEME))
    assertNull(Store.get(C.K_FAVS)) // 缺键被 remove
    assertNull(Store.get("radio.junk"))
    Store.init(dir)
    assertNull(Store.get(C.K_FAVS)) // remove 已落盘
  }
  @Test fun untrustedReadAlsoBlocksCheckedAndVersionedWrites() {
    Store.set(C.K_VOL, "30")
    val before = Store.snapshotVersioned()
    val f = File(dir, "store.json")
    f.writeText("invalid")
    Store.init(dir)
    assertFalse(Store.setChecked(C.K_VOL, "90"))
    assertFalse(Store.removeChecked(C.K_VOL))
    assertFalse(Store.versionIs(before.version))
    assertFalse(Store.applyAllCheckedIfVersion(mapOf(C.K_VOL to "90"), before.version).ok)
    assertFalse(Store.restoreIfVersion(before.data, before.version))
    assertTrue(runCatching { Store.snapshotVersioned() }.isFailure)
    assertEquals("invalid", f.readText())
    assertNull(Store.get(C.K_VOL))
  }

}
