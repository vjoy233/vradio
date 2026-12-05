package io.github.vjoy233.vradio.data

/** Library 装配/健康提交共用短临界区；探测期不持锁。导入跨 IO/Main 的期间显式关闭健康写入，
 * 结束前必须重载 Library（包括补偿失败），旧探测无论导入成功与否均作废。 */
internal object HealthDomain {
  val lock = Any()
  var epoch = 0L
    private set
  @Volatile var importing = false
    private set
  @Volatile var publishing = false
    private set
  fun changed() { check(epoch < Long.MAX_VALUE) { "健康代际耗尽" }; epoch++ }
  fun beginImport(): Boolean = synchronized(lock) {
    if (importing) false else { changed(); importing = true; true }
  }
  fun endImport() = synchronized(lock) { changed(); importing = false }
  fun beginPublish() = synchronized(lock) { changed(); publishing = true }
  fun endPublish() = synchronized(lock) { if (publishing) { changed(); publishing = false } }
}
