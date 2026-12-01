package com.goodfish.jarvy

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

data class MobileUpdateSnapshot(
    val currentVersion: String,
    val latestVersion: String? = null,
    val updateAvailable: Boolean = false,
    val releaseUrl: String? = null,
    val apkUrl: String? = null,
    val sha256Url: String? = null,
    val phase: String = "idle",
    val progressPct: Int = 0,
    val error: String? = null,
) {
    fun toJsonString(): String = JSONObject().apply {
        put("currentVersion", currentVersion)
        put("latestVersion", latestVersion ?: JSONObject.NULL)
        put("updateAvailable", updateAvailable)
        put("releaseUrl", releaseUrl ?: JSONObject.NULL)
        put("canDirectInstall", !apkUrl.isNullOrBlank())
        put("phase", phase)
        put("progressPct", progressPct)
        put("error", error ?: JSONObject.NULL)
    }.toString()
}

/** Checks GitHub Releases for `Jarvy-<ver>-android.apk` + `.apk.sha256`, verifies SHA-256 checksum,
 * and launches Android's system package installer via FileProvider (mirrors Desktop A117 updater). */
class MobileUpdater(
    private val context: Context,
    private val onStatus: (MobileUpdateSnapshot) -> Unit,
) {
    private val worker = Executors.newSingleThreadExecutor()
    private val busy = AtomicBoolean(false)
    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build()

    @Volatile
    private var snapshot = MobileUpdateSnapshot(currentVersion = cleanVersion(BuildConfig.VERSION_NAME))

    fun current(): MobileUpdateSnapshot = snapshot

    private fun update(transform: (MobileUpdateSnapshot) -> MobileUpdateSnapshot) {
        snapshot = transform(snapshot)
        onStatus(snapshot)
    }

    fun checkNow() {
        if (!busy.compareAndSet(false, true)) return
        update { it.copy(phase = "checking", error = null) }
        worker.execute {
            try {
                val req = Request.Builder()
                    .url(RELEASES_API)
                    .header("Accept", "application/vnd.github+json")
                    .header("User-Agent", "JarvyMobile/${BuildConfig.VERSION_NAME}")
                    .build()
                client.newCall(req).execute().use { res ->
                    if (!res.isSuccessful) throw IllegalStateException("GitHub answered HTTP ${res.code}")
                    val json = JSONObject(res.body?.string().orEmpty())
                    val tag = json.optString("tag_name", "").removePrefix("v").trim()
                    val htmlUrl = json.optString("html_url", RELEASES_URL).ifBlank { RELEASES_URL }
                    val assets = json.optJSONArray("assets")
                    var apkUrl: String? = null
                    var shaUrl: String? = null
                    if (assets != null) {
                        for (i in 0 until assets.length()) {
                            val a = assets.optJSONObject(i) ?: continue
                            val name = a.optString("name", "")
                            val dl = a.optString("browser_download_url", "")
                            if (name.endsWith("-android.apk")) apkUrl = dl
                            else if (name.endsWith("-android.apk.sha256")) shaUrl = dl
                        }
                    }
                    val newer = tag.isNotEmpty() && compareSemver(tag, snapshot.currentVersion) > 0
                    update {
                        it.copy(
                            latestVersion = tag.ifEmpty { null },
                            updateAvailable = newer,
                            releaseUrl = htmlUrl,
                            apkUrl = apkUrl,
                            sha256Url = shaUrl,
                            phase = "idle",
                            progressPct = 0,
                            error = null,
                        )
                    }
                }
            } catch (err: Exception) {
                update { it.copy(phase = "error", error = err.message ?: "Update check failed") }
            } finally {
                busy.set(false)
            }
        }
    }

    fun installNow() {
        val currentSnap = snapshot
        val apkUrl = currentSnap.apkUrl ?: return
        if (!busy.compareAndSet(false, true)) return
        update { it.copy(phase = "downloading", progressPct = 0, error = null) }
        worker.execute {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
                    val settingsIntent = Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${context.packageName}"),
                    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    context.startActivity(settingsIntent)
                    update { it.copy(phase = "idle", error = "Allow installing unknown apps for Jarvy, then tap Update again.") }
                    return@execute
                }

                // 1. Fetch expected SHA-256 sidecar if published.
                val expectedSha = currentSnap.sha256Url?.let { fetchExpectedSha256(it) }

                // 2. Download APK into cache/updates/ while streaming SHA-256 digest.
                val dir = File(context.cacheDir, "updates").apply { mkdirs() }
                val dest = File(dir, "jarvy-update.apk")
                val tmp = File(dir, "jarvy-update.apk.part")
                val req = Request.Builder()
                    .url(apkUrl)
                    .header("User-Agent", "JarvyMobile/${BuildConfig.VERSION_NAME}")
                    .build()
                val digest = MessageDigest.getInstance("SHA-256")
                client.newCall(req).execute().use { res ->
                    if (!res.isSuccessful) throw IllegalStateException("Download failed: HTTP ${res.code}")
                    val body = res.body ?: throw IllegalStateException("Empty APK response")
                    val total = body.contentLength()
                    var received = 0L
                    var lastPct = -1
                    body.byteStream().use { src ->
                        FileOutputStream(tmp).use { out ->
                            val buf = ByteArray(32 * 1024)
                            while (true) {
                                val n = src.read(buf)
                                if (n == -1) break
                                out.write(buf, 0, n)
                                digest.update(buf, 0, n)
                                received += n
                                if (total > 0) {
                                    val pct = ((received * 100) / total).toInt().coerceIn(0, 100)
                                    if (pct != lastPct) {
                                        lastPct = pct
                                        update { it.copy(phase = "downloading", progressPct = pct) }
                                    }
                                }
                            }
                        }
                    }
                }

                // 3. Verify SHA-256 strictly before launching package installer.
                update { it.copy(phase = "verifying", progressPct = 100) }
                val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                if (expectedSha != null && !actualSha.equals(expectedSha, ignoreCase = true)) {
                    tmp.delete()
                    throw SecurityException("APK SHA-256 checksum mismatch")
                }
                if (dest.exists()) dest.delete()
                if (!tmp.renameTo(dest)) {
                    tmp.copyTo(dest, overwrite = true)
                    tmp.delete()
                }

                // 4. Launch Android package installer via FileProvider URI.
                update { it.copy(phase = "installing", progressPct = 100) }
                val apkUri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", dest)
                val installIntent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(apkUri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                context.startActivity(installIntent)
                update { it.copy(phase = "idle") }
            } catch (err: Exception) {
                update { it.copy(phase = "error", error = err.message ?: "Update install failed") }
            } finally {
                busy.set(false)
            }
        }
    }

    fun close() {
        worker.shutdownNow()
        client.dispatcher.executorService.shutdown()
        client.connectionPool.evictAll()
    }

    private fun fetchExpectedSha256(url: String): String {
        val req = Request.Builder()
            .url(url)
            .header("User-Agent", "JarvyMobile/${BuildConfig.VERSION_NAME}")
            .build()
        client.newCall(req).execute().use { res ->
            if (!res.isSuccessful) throw IllegalStateException("Checksum download failed: HTTP ${res.code}")
            val token = res.body?.string().orEmpty().trim().split(Regex("\\s+")).firstOrNull().orEmpty()
            if (!Regex("^[0-9a-fA-F]{64}$").matches(token)) {
                throw IllegalStateException("Invalid SHA-256 checksum sidecar")
            }
            return token.lowercase()
        }
    }

    companion object {
        private const val RELEASES_API = "https://api.github.com/repos/AzzzGoodFish/Jarvy/releases/latest"
        private const val RELEASES_URL = "https://github.com/AzzzGoodFish/Jarvy/releases/latest"

        fun cleanVersion(raw: String): String = raw.substringBefore('-').trim().ifEmpty { "0.0.0" }

        fun compareSemver(a: String, b: String): Int {
            val pa = cleanVersion(a).split('.').map { it.toIntOrNull() ?: 0 }
            val pb = cleanVersion(b).split('.').map { it.toIntOrNull() ?: 0 }
            for (i in 0 until 3) {
                val diff = pa.getOrElse(i) { 0 } - pb.getOrElse(i) { 0 }
                if (diff != 0) return diff
            }
            return 0
        }
    }
}
