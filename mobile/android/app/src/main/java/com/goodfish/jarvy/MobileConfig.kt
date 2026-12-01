package com.goodfish.jarvy

import android.content.Context
import android.net.Uri
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.net.URI

data class ServerProfile(
    val server: String,
    val caPem: String?,
    val caFingerprint: String?,
    val gateKey: String?,
)

data class PairingPayload(
    val server: String,
    val fingerprint: String?,
    val gateKey: String?,
)

/** Keystore-backed configuration for the paired Jarvy server (A117). */
class MobileConfig(context: Context) {
    private val prefs by lazy {
        val appCtx = context.applicationContext
        val masterKey = MasterKey.Builder(appCtx)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        EncryptedSharedPreferences.create(
            appCtx,
            PREFS_NAME,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
    }

    fun load(): ServerProfile? {
        val server = prefs.getString(KEY_SERVER, null)?.trim().orEmpty()
        if (server.isEmpty()) return null
        return ServerProfile(
            server = server,
            caPem = prefs.getString(KEY_CA_PEM, null)?.takeIf { it.isNotBlank() },
            caFingerprint = prefs.getString(KEY_CA_FINGERPRINT, null)?.takeIf { it.isNotBlank() },
            gateKey = prefs.getString(KEY_GATE_KEY, null)?.takeIf { it.isNotBlank() },
        )
    }

    fun save(profile: ServerProfile) {
        prefs.edit()
            .putString(KEY_SERVER, profile.server)
            .putString(KEY_CA_PEM, profile.caPem)
            .putString(KEY_CA_FINGERPRINT, profile.caFingerprint)
            .putString(KEY_GATE_KEY, profile.gateKey)
            .apply()
    }

    fun clear() {
        prefs.edit().clear().apply()
    }

    fun loadSessionCookie(): String? = prefs.getString(KEY_SESSION_COOKIE, null)?.takeIf { it.isNotBlank() }

    fun saveSessionCookie(cookie: String?) {
        prefs.edit().apply {
            if (cookie.isNullOrBlank()) remove(KEY_SESSION_COOKIE) else putString(KEY_SESSION_COOKIE, cookie)
        }.apply()
    }

    fun isPushEnabled(): Boolean = prefs.getBoolean(KEY_PUSH_ENABLED, true)

    fun setPushEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_PUSH_ENABLED, enabled).apply()
    }

    fun loadLastEventId(): String? = prefs.getString(KEY_LAST_EVENT_ID, null)?.takeIf { it.isNotBlank() }

    fun saveLastEventId(id: String?) {
        prefs.edit().apply {
            if (id.isNullOrBlank()) remove(KEY_LAST_EVENT_ID) else putString(KEY_LAST_EVENT_ID, id)
        }.apply()
    }

    companion object {
        private const val PREFS_NAME = "jarvy_mobile_config"
        private const val KEY_SERVER = "server"
        private const val KEY_CA_PEM = "ca_pem"
        private const val KEY_CA_FINGERPRINT = "ca_fingerprint"
        private const val KEY_GATE_KEY = "gate_key"
        private const val KEY_SESSION_COOKIE = "session_cookie"
        private const val KEY_PUSH_ENABLED = "push_enabled"
        private const val KEY_LAST_EVENT_ID = "last_event_id"

        /** Normalizes a user-typed host/URL into a clean `scheme://host[:port]` origin, or null if invalid. */
        fun normalizeOrigin(raw: String): String? {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) return null
            val candidate = if (trimmed.startsWith("http://", ignoreCase = true) ||
                trimmed.startsWith("https://", ignoreCase = true)
            ) trimmed else "https://$trimmed"
            return try {
                val uri = URI(candidate)
                val scheme = uri.scheme?.lowercase() ?: return null
                if (scheme != "http" && scheme != "https") return null
                val host = uri.host ?: return null
                val port = uri.port
                val defaultPort = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
                val hostPart = if (host.contains(":") && !host.startsWith("[")) "[$host]" else host
                if (port == -1 || defaultPort) "$scheme://$hostPart" else "$scheme://$hostPart:$port"
            } catch (_: Exception) {
                null
            }
        }

        /** Normalizes a SHA-256 hex fingerprint (strips colons/spaces and lowercases). */
        fun normalizeFingerprint(raw: String?): String? {
            if (raw.isNullOrBlank()) return null
            val hex = raw.replace(Regex("[^0-9a-fA-F]"), "").lowercase()
            return if (hex.length == 64) hex else null
        }

        /** Formats a 64-char hex SHA-256 digest as colon-separated uppercase pairs for human verification. */
        fun formatFingerprint(hex: String): String =
            hex.uppercase().chunked(2).joinToString(":")

        /** Parses `jarvy://pair?s=<origin>&f=<sha256>&g=<gateKey>` QR payloads. */
        fun parsePairingUri(raw: String): PairingPayload? {
            val trimmed = raw.trim()
            if (!trimmed.startsWith("jarvy://pair", ignoreCase = true)) return null
            val uri = Uri.parse(trimmed)
            val origin = normalizeOrigin(uri.getQueryParameter("s").orEmpty()) ?: return null
            val fpRaw = uri.getQueryParameter("f")
            val fp = if (fpRaw.isNullOrBlank()) null else (normalizeFingerprint(fpRaw) ?: return null)
            val gateKey = uri.getQueryParameter("g")?.trim()?.takeIf { it.isNotEmpty() }
            return PairingPayload(server = origin, fingerprint = fp, gateKey = gateKey)
        }
    }
}
