package io.github.vjoy233.vradio.discovery

import org.json.JSONObject
import java.security.MessageDigest
import java.net.URI
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/** C3 预发布只读精选 sidecar 解析面；不联网、不写文件、不接主库/UI。 */
data class DiscoveryItem(
  val name: String,
  val url: String,
  val genre: String,
  val upstream: String,
  val commit: String,
)

data class DiscoverySource(
  val v: Int,
  val source: String,
  val license: String,
  val commit: String,
  val generatedAt: String,
  val items: List<DiscoveryItem>,
)

data class DiscoveryManifest(val v: Int, val sha256: String, val bytes: Int)

object DiscoverySourceParser {
  const val MAX_BYTES = 512 * 1024
  const val MAX_ITEMS = 300
  const val MAX_MANIFEST_BYTES = 4096
  const val MAX_NAME = 200
  const val MAX_GENRE = 120
  const val MAX_URL = 2048
  const val SOURCE = "recommended-radio-streams"
  const val LICENSE = "CC0-1.0"
  private val SHA = Regex("[0-9a-f]{40}")
  private val HASH = Regex("[0-9a-f]{64}")
  private val ISO = Regex("\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z")
  // Instant.toString() 会把 .000Z 归一化为秒级；固定三位 formatter 才能与 Web Date#toISOString 同口径。
  private val ISO_FORMAT = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss.SSSX").withZone(ZoneOffset.UTC)

  private fun str(o: JSONObject, key: String): String? = o.opt(key) as? String

  private fun canonicalInstant(s: String): Instant? {
    if (!ISO.matches(s)) return null
    val instant = runCatching { Instant.parse(s) }.getOrNull() ?: return null
    return instant.takeIf { ISO_FORMAT.format(it) == s }
  }

  private fun urlOk(s: String): Boolean = runCatching {
    val u = URI(s)
    (u.scheme?.lowercase() == "http" || u.scheme?.lowercase() == "https") &&
      !u.host.isNullOrBlank() && u.rawUserInfo == null && u.rawFragment == null &&
      !s.any { it <= ' ' || it == '"' || it == '<' || it == '>' }
  }.getOrDefault(false)

  fun parse(text: String, maxBytes: Int = MAX_BYTES): DiscoverySource? {
    if (maxBytes < 1 || text.isEmpty() || text.length > maxBytes || text.length > MAX_BYTES) return null
    val bytes = text.toByteArray(Charsets.UTF_8)
    if (bytes.size > maxBytes || bytes.size > MAX_BYTES) return null
    return runCatching {
      val o = JSONObject(text)
      val source = str(o, "source")
      val license = str(o, "license")
      val commit = str(o, "commit")
      val generated = str(o, "generatedAt")
      if (o.opt("v") != 1 || source != SOURCE || license != LICENSE ||
        commit == null || !SHA.matches(commit) || generated == null || canonicalInstant(generated) == null) return@runCatching null
      val a = o.optJSONArray("items") ?: return@runCatching null
      if (a.length() !in 1..MAX_ITEMS) return@runCatching null
      val seen = HashSet<String>(a.length())
      val items = ArrayList<DiscoveryItem>(a.length())
      for (i in 0 until a.length()) {
        val x = a.optJSONObject(i) ?: return@runCatching null
        val name = str(x, "name")?.trim() ?: return@runCatching null
        val url = str(x, "url")?.trim() ?: return@runCatching null
        val genre = str(x, "genre")?.trim() ?: return@runCatching null
        val upstream = str(x, "upstream") ?: return@runCatching null
        val ic = str(x, "commit") ?: return@runCatching null
        if (name.isEmpty() || name.length > MAX_NAME || genre.length > MAX_GENRE ||
          upstream != SOURCE || !urlOk(url) || url.length > MAX_URL || ic != commit || !seen.add(url)) return@runCatching null
        items += DiscoveryItem(name, url, genre, upstream, ic)
      }
      DiscoverySource(1, SOURCE, LICENSE, commit, generated, items)
    }.getOrNull()
  }

  fun parseManifest(text: String): DiscoveryManifest? {
    if (text.isEmpty() || text.length > MAX_MANIFEST_BYTES || text.toByteArray(Charsets.UTF_8).size > MAX_MANIFEST_BYTES) return null
    return runCatching {
      val o = JSONObject(text)
      val h = str(o, "sha256")
      val n = o.opt("bytes")
      if (o.opt("v") != 1 || h == null || !HASH.matches(h) || n !is Int || n < 1 || n > MAX_BYTES) null
      else DiscoveryManifest(1, h, n)
    }.getOrNull()
  }

  /** 校验 sidecar UTF-8 字节数与独立 manifest；通过后再交给 parse。 */
  fun verify(text: String, manifest: DiscoveryManifest): Boolean {
    if (manifest.v != 1 || !HASH.matches(manifest.sha256) || manifest.bytes !in 1..MAX_BYTES ||
      text.isEmpty() || text.length > MAX_BYTES || text.length > manifest.bytes) return false
    val b = text.toByteArray(Charsets.UTF_8)
    if (b.size != manifest.bytes || b.size > MAX_BYTES) return false
    val got = MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }
    return got == manifest.sha256 && parse(text) != null
  }
}
