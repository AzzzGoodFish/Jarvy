package com.goodfish.jarvy

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.content.ContextCompat
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/** Self-hosted zero-FCM background SSE listener: connects directly to `/api/events` over pinned TLS + `X-Jarvy-Gate`
 * with `Last-Event-ID` resume and fires native notifications for incoming messages and Bot approval cards. */
class NotificationService : Service() {
    private val running = AtomicBoolean(false)
    private var workerThread: Thread? = null

    @Volatile
    private var activeCall: Call? = null

    @Volatile
    private var httpClient: OkHttpClient? = null

    private val memberNames = ConcurrentHashMap<String, String>()

    @Volatile
    private var myActorId: String = ""

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        val config = MobileConfig(this)
        val profile = config.load()
        val cookie = config.loadSessionCookie()
        if (profile == null || cookie == null || !config.isPushEnabled() || !NotificationHelper.hasPermission(this)) {
            stopSelf()
            return START_NOT_STICKY
        }

        val notif = NotificationHelper.buildServiceNotification(this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NotificationHelper.SERVICE_NOTIFICATION_ID,
                notif,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        } else {
            startForeground(NotificationHelper.SERVICE_NOTIFICATION_ID, notif)
        }

        if (running.compareAndSet(false, true)) {
            workerThread = Thread({ runLoop(config) }, "jarvy-sse-push").apply {
                isDaemon = true
                start()
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running.set(false)
        try { activeCall?.cancel() } catch (_: Exception) {}
        activeCall = null
        workerThread?.interrupt()
        workerThread = null
        httpClient?.dispatcher?.executorService?.shutdown()
        httpClient?.connectionPool?.evictAll()
        httpClient = null
        super.onDestroy()
    }

    private fun runLoop(config: MobileConfig) {
        var backoffMs = 2_000L
        while (running.get()) {
            val profile = config.load()
            val cookie = config.loadSessionCookie()
            if (profile == null || cookie == null || !config.isPushEnabled()) break

            val client = TrustPin.buildClient(profile.caPem, readTimeoutMs = 0L)
            httpClient = client
            try {
                loadIdentity(client, profile, cookie)
                val lastId = config.loadLastEventId()
                val reqBuilder = Request.Builder()
                    .url("${profile.server}/api/events")
                    .header("Accept", "text/event-stream")
                    .header("Cache-Control", "no-cache")
                    .header("Cookie", cookie)
                    .apply {
                        if (!profile.gateKey.isNullOrBlank()) header(TrustPin.API_GATE_HEADER, profile.gateKey)
                        if (!lastId.isNullOrBlank()) header("Last-Event-ID", lastId)
                    }
                val call = client.newCall(reqBuilder.build())
                activeCall = call
                call.execute().use { res ->
                    if (res.code == 401 || res.code == 403) {
                        // Signed out or revoked session: stop cleanly until user signs in again.
                        config.saveSessionCookie(null)
                        running.set(false)
                        return
                    }
                    if (!res.isSuccessful) throw IllegalStateException("HTTP ${res.code}")
                    backoffMs = 2_000L
                    val body = res.body ?: return@use
                    val reader = BufferedReader(InputStreamReader(body.byteStream(), Charsets.UTF_8))
                    var eventType = "message"
                    var eventId: String? = null
                    val dataBuf = StringBuilder()
                    while (running.get()) {
                        val line = reader.readLine() ?: break
                        when {
                            line.isEmpty() -> {
                                if (dataBuf.isNotEmpty()) {
                                    val payload = dataBuf.toString().trimEnd('\n')
                                    if (!eventId.isNullOrBlank()) config.saveLastEventId(eventId)
                                    handleEvent(eventType, payload)
                                    dataBuf.setLength(0)
                                }
                                eventType = "message"
                                eventId = null
                            }
                            line.startsWith(":") -> { /* heartbeat */ }
                            line.startsWith("event:") -> eventType = line.substring(6).trim()
                            line.startsWith("id:") -> eventId = line.substring(3).trim()
                            line.startsWith("data:") -> {
                                dataBuf.append(line.substring(5).trimStart()).append('\n')
                            }
                        }
                    }
                }
            } catch (_: Exception) {
                // Transient network drop; reconnect with bounded exponential backoff.
            } finally {
                activeCall = null
                client.dispatcher.executorService.shutdown()
                client.connectionPool.evictAll()
                if (httpClient === client) httpClient = null
            }

            if (!running.get()) break
            try {
                Thread.sleep(backoffMs)
            } catch (_: InterruptedException) {
                break
            }
            backoffMs = minOf(backoffMs * 2, 30_000L)
        }
        stopSelf()
    }

    private fun loadIdentity(client: OkHttpClient, profile: ServerProfile, cookie: String) {
        val meReq = Request.Builder()
            .url("${profile.server}/api/me")
            .header("Cookie", cookie)
            .apply { if (!profile.gateKey.isNullOrBlank()) header(TrustPin.API_GATE_HEADER, profile.gateKey) }
            .build()
        var username = ""
        client.newCall(meReq).execute().use { res ->
            if (res.isSuccessful) {
                val json = JSONObject(res.body?.string().orEmpty())
                username = json.optString("username", "")
            }
        }
        val membersReq = Request.Builder()
            .url("${profile.server}/api/members")
            .header("Cookie", cookie)
            .apply { if (!profile.gateKey.isNullOrBlank()) header(TrustPin.API_GATE_HEADER, profile.gateKey) }
            .build()
        client.newCall(membersReq).execute().use { res ->
            if (res.isSuccessful) {
                val json = JSONObject(res.body?.string().orEmpty())
                val arr = json.optJSONArray("members") ?: JSONArray()
                for (i in 0 until arr.length()) {
                    val m = arr.optJSONObject(i) ?: continue
                    val id = m.optString("id", "")
                    val name = m.optString("name", "")
                    val kind = m.optString("kind", "")
                    if (id.isNotEmpty() && name.isNotEmpty()) {
                        memberNames[id] = name
                        if (kind == "user" && name == username) myActorId = id
                    }
                }
            }
        }
    }

    private fun handleEvent(eventType: String, payload: String) {
        if (MainActivity.isForeground) return
        if (eventType != "message") return
        try {
            val root = JSONObject(payload)
            val chat = root.optJSONObject("chat") ?: return
            val message = root.optJSONObject("message") ?: return
            val senderId = message.optString("senderId", "")
            if (senderId.isNotEmpty() && senderId == myActorId) return

            val chatId = message.optString("chatId", chat.optString("id", ""))
            if (chatId.isEmpty()) return
            val chatType = chat.optString("type", "")
            val chatTitle = chat.optString("title", "").trim()
            val senderName = memberNames[senderId]?.takeIf { it.isNotBlank() } ?: "Jarvy"

            // Detect pending confirmation / question / access-grant cards inside message.questions.
            val questions = message.optJSONArray("questions")
            var pendingApprovalPrompt: String? = null
            if (questions != null) {
                for (i in 0 until questions.length()) {
                    val q = questions.optJSONObject(i) ?: continue
                    if (q.optString("state", "") == "pending") {
                        pendingApprovalPrompt = q.optString("prompt", "")
                            .ifBlank { q.optString("title", "") }
                            .ifBlank { getString(R.string.notif_approval_body) }
                        break
                    }
                }
            }

            if (pendingApprovalPrompt != null) {
                val title = "$senderName · ${getString(R.string.notif_approval_title)}"
                NotificationHelper.showChatNotification(
                    context = this,
                    title = title,
                    body = pendingApprovalPrompt,
                    chatId = chatId,
                    highPriority = true,
                )
                return
            }

            val mentions = message.optJSONArray("mentions")
            var mentionsMe = false
            if (mentions != null && myActorId.isNotEmpty()) {
                for (i in 0 until mentions.length()) {
                    if (mentions.optString(i, "") == myActorId) {
                        mentionsMe = true
                        break
                    }
                }
            }
            if (chatType != "dm" && !mentionsMe) return

            val shortTitle = if (chatTitle.length > 32) "${chatTitle.take(32)}…" else chatTitle
            val notifTitle = if (chatType == "dm" || shortTitle.isEmpty()) senderName else "$senderName · $shortTitle"
            val cleaned = message.optString("content", "")
                .replace(Regex("\\[\\[q\\d+]]"), "")
                .replace(Regex("\\s+"), " ")
                .trim()
                .ifEmpty { getString(R.string.notif_attachment) }

            NotificationHelper.showChatNotification(
                context = this,
                title = notifTitle,
                body = cleaned,
                chatId = chatId,
                highPriority = false,
            )
        } catch (_: Exception) {
            // Malformed payload; ignore
        }
    }

    companion object {
        private const val ACTION_STOP = "com.goodfish.jarvy.STOP_PUSH"

        fun sync(context: Context) {
            val config = MobileConfig(context)
            val ready = config.load() != null &&
                config.loadSessionCookie() != null &&
                config.isPushEnabled() &&
                NotificationHelper.hasPermission(context)
            if (ready) {
                try {
                    ContextCompat.startForegroundService(context, Intent(context, NotificationService::class.java))
                } catch (_: Exception) {
                    // Android 12+ background start restriction; will start on next foreground resume.
                }
            } else {
                stop(context)
            }
        }

        fun stop(context: Context) {
            try {
                context.stopService(Intent(context, NotificationService::class.java))
            } catch (_: Exception) {}
        }
    }
}
