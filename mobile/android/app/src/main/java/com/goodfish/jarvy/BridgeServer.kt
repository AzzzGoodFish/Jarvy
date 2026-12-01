package com.goodfish.jarvy

import android.content.res.AssetManager
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.Locale
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** Hardened localhost UI bridge for Jarvy Mobile (A117):
 * - Serves bundled `assets/web/` locally so the remote Jarvy server can run with `--no-web`.
 * - Proxies `/api/` HTTP, SSE (`/api/events`), uploads/downloads, and `/api/terminals/:id/ws` WebSockets
 *   over pinned TLS (`caPem`) while injecting `X-Jarvy-Gate` (never exposed to WebView JS).
 * - Protects the loopback port with a per-launch 256-bit `HttpOnly; SameSite=Strict` `_jarvy_bridge` cookie
 *   minted via a one-time boot URL token inside WebView's UID-isolated cookie store. */
class BridgeServer(
    private val assets: AssetManager,
    val profile: ServerProfile,
    private val onSessionCookie: ((String?) -> Unit)? = null,
) {
    private val random = SecureRandom()
    private val secret: String = randomToken()
    private val bootToken = AtomicReference<String?>(null)
    private val running = AtomicBoolean(false)
    private val executor: ExecutorService = Executors.newCachedThreadPool()

    private val httpClient: OkHttpClient = TrustPin.buildClient(profile.caPem, readTimeoutMs = 60_000L)
    private val streamClient: OkHttpClient = TrustPin.buildClient(profile.caPem, readTimeoutMs = 0L)

    @Volatile
    private var serverSocket: ServerSocket? = null

    @Volatile
    var port: Int = 0
        private set

    val origin: String
        get() = "http://127.0.0.1:$port"

    fun start(): String {
        if (running.getAndSet(true)) return origin
        val srv = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        serverSocket = srv
        port = srv.localPort
        executor.execute { acceptLoop(srv) }
        return origin
    }

    /** Mints a single-use boot URL that exchanges for the `HttpOnly` `_jarvy_bridge` cookie and redirects to `/`. */
    fun mintBootUrl(targetPath: String = "/"): String {
        val tok = randomToken()
        bootToken.set(tok)
        val cleanPath = if (targetPath.startsWith("/")) targetPath else "/$targetPath"
        val sep = if (cleanPath.contains("?")) "&" else "?"
        return "$origin$cleanPath${sep}_bridge=$tok"
    }

    fun close() {
        if (!running.getAndSet(false)) return
        try { serverSocket?.close() } catch (_: Exception) {}
        serverSocket = null
        httpClient.dispatcher.executorService.shutdown()
        httpClient.connectionPool.evictAll()
        streamClient.dispatcher.executorService.shutdown()
        streamClient.connectionPool.evictAll()
        executor.shutdownNow()
    }

    private fun acceptLoop(srv: ServerSocket) {
        while (running.get() && !srv.isClosed) {
            try {
                val socket = srv.accept()
                socket.tcpNoDelay = true
                executor.execute { handleConnection(socket) }
            } catch (_: Exception) {
                if (!running.get()) break
            }
        }
    }

    private fun handleConnection(socket: Socket) {
        try {
            socket.soTimeout = 30_000
            val input = BufferedInputStream(socket.getInputStream(), 16 * 1024)
            val output = socket.getOutputStream()

            val requestLine = readLineCrlf(input) ?: return
            val parts = requestLine.split(" ")
            if (parts.size < 2) {
                writeSimple(output, 400, "Bad Request", "Bad Request")
                return
            }
            val method = parts[0].uppercase(Locale.ROOT)
            val rawTarget = parts[1]

            val headers = LinkedHashMap<String, MutableList<String>>()
            var headerCount = 0
            while (true) {
                val line = readLineCrlf(input) ?: return
                if (line.isEmpty()) break
                if (++headerCount > 128) {
                    writeSimple(output, 431, "Request Header Fields Too Large", "Too many headers")
                    return
                }
                val idx = line.indexOf(':')
                if (idx <= 0) continue
                val key = line.substring(0, idx).trim().lowercase(Locale.ROOT)
                val value = line.substring(idx + 1).trim()
                headers.getOrPut(key) { mutableListOf() }.add(value)
            }

            // 1. One-time boot token exchange -> HttpOnly SameSite=Strict _jarvy_bridge cookie.
            if (method == "GET" && rawTarget.contains("_bridge=")) {
                val handled = tryHandleBootExchange(rawTarget, output)
                if (handled) return
            }

            // 2. Verify _jarvy_bridge cookie on every request (prevents other local apps accessing the port).
            val rawCookies = headers["cookie"]?.joinToString("; ").orEmpty()
            val bridgeCookie = extractCookie(rawCookies, BRIDGE_COOKIE)
            if (!constantTimeEquals(bridgeCookie, secret)) {
                writeSimple(output, 403, "Forbidden", "Forbidden")
                return
            }

            val upgrade = headers["upgrade"]?.firstOrNull()?.lowercase(Locale.ROOT)
            if (upgrade == "websocket") {
                socket.soTimeout = 0
                handleWebSocket(socket, input, output, rawTarget, headers, rawCookies)
                return
            }

            val pathOnly = rawTarget.substringBefore('?')
            if (pathOnly.startsWith("/api/") || pathOnly == "/api") {
                handleApiProxy(socket, method, rawTarget, headers, rawCookies, input, output)
            } else {
                handleStaticAsset(method, pathOnly, output)
            }
        } catch (_: Exception) {
            // Connection closed or reset by peer
        } finally {
            try { socket.close() } catch (_: Exception) {}
        }
    }

    private fun tryHandleBootExchange(rawTarget: String, output: OutputStream): Boolean {
        val path = rawTarget.substringBefore('?')
        val query = rawTarget.substringAfter('?', "")
        var provided: String? = null
        val kept = mutableListOf<String>()
        for (pair in query.split('&')) {
            if (pair.isEmpty()) continue
            val k = pair.substringBefore('=')
            val v = pair.substringAfter('=', "")
            if (k == "_bridge") {
                provided = URLDecoder.decode(v, "UTF-8")
            } else {
                kept.add(pair)
            }
        }
        val expected = bootToken.get() ?: return false
        if (!constantTimeEquals(provided, expected)) return false
        bootToken.compareAndSet(expected, null)

        val redirectTo = if (kept.isEmpty()) path.ifEmpty { "/" } else "$path?${kept.joinToString("&")}"
        val res = buildString {
            append("HTTP/1.1 302 Found\r\n")
            append("Location: $redirectTo\r\n")
            append("Set-Cookie: $BRIDGE_COOKIE=$secret; Path=/; HttpOnly; SameSite=Strict\r\n")
            append("Cache-Control: no-store\r\n")
            append("Content-Length: 0\r\n")
            append("Connection: close\r\n\r\n")
        }
        output.write(res.toByteArray(Charsets.ISO_8859_1))
        output.flush()
        return true
    }

    private fun handleStaticAsset(method: String, rawPath: String, output: OutputStream) {
        if (method != "GET" && method != "HEAD") {
            writeSimple(output, 405, "Method Not Allowed", "Method Not Allowed")
            return
        }
        val decoded = try {
            URLDecoder.decode(rawPath, "UTF-8")
        } catch (_: Exception) {
            "/"
        }
        val normalized = normalizeAssetPath(decoded)
        var assetPath = if (normalized.isEmpty()) "web/index.html" else "web/$normalized"
        var stream = openAssetOrNull(assetPath)
        if (stream == null && !normalized.contains('.')) {
            assetPath = "web/index.html"
            stream = openAssetOrNull(assetPath)
        }
        if (stream == null) {
            writeSimple(output, 404, "Not Found", "Not Found")
            return
        }
        val bytes = stream.use { it.readBytes() }
        val mime = mimeType(assetPath)
        val cache = if (assetPath.startsWith("web/assets/")) "public, max-age=31536000, immutable" else "no-cache"
        val header = buildString {
            append("HTTP/1.1 200 OK\r\n")
            append("Content-Type: $mime\r\n")
            append("Content-Length: ${bytes.size}\r\n")
            append("Cache-Control: $cache\r\n")
            append("Connection: close\r\n\r\n")
        }
        output.write(header.toByteArray(Charsets.ISO_8859_1))
        if (method != "HEAD") output.write(bytes)
        output.flush()
    }

    private fun handleApiProxy(
        socket: Socket,
        method: String,
        rawTarget: String,
        headers: Map<String, List<String>>,
        rawCookies: String,
        input: BufferedInputStream,
        output: OutputStream,
    ) {
        val bodyBytes = readRequestBody(method, headers, input)
        val contentType = headers["content-type"]?.firstOrNull()
        val reqBody = when {
            bodyBytes != null -> bodyBytes.toRequestBody(contentType?.toMediaTypeOrNull())
            method in METHODS_REQUIRING_BODY -> ByteArray(0).toRequestBody(contentType?.toMediaTypeOrNull())
            else -> null
        }

        val reqBuilder = Request.Builder()
            .url("${profile.server}$rawTarget")
            .method(method, reqBody)

        for ((name, values) in headers) {
            if (name in SKIP_REQUEST_HEADERS) continue
            for (value in values) {
                val rewritten = when (name) {
                    "origin" -> profile.server
                    "referer" -> if (value.startsWith(origin)) profile.server + value.removePrefix(origin) else value
                    else -> value
                }
                reqBuilder.addHeader(name, rewritten)
            }
        }

        val upstreamCookie = stripCookie(rawCookies, BRIDGE_COOKIE)
        if (upstreamCookie.isNotEmpty()) {
            reqBuilder.header("Cookie", upstreamCookie)
            extractSessionCookiePair(upstreamCookie)?.let { onSessionCookie?.invoke(it) }
        }
        if (!profile.gateKey.isNullOrBlank()) reqBuilder.header(TrustPin.API_GATE_HEADER, profile.gateKey)

        val isSse = rawTarget.startsWith("/api/events") ||
            headers["accept"]?.any { it.contains("text/event-stream", ignoreCase = true) } == true
        val client = if (isSse) streamClient else httpClient
        if (isSse) socket.soTimeout = 0

        try {
            client.newCall(reqBuilder.build()).execute().use { res ->
                val resContentType = res.header("Content-Type").orEmpty()
                val resBody = res.body
                val contentLength = resBody?.contentLength() ?: -1L
                val streamChunked = isSse || resContentType.contains("text/event-stream", ignoreCase = true) || contentLength < 0L

                val head = buildString {
                    append("HTTP/1.1 ${res.code} ${res.message.ifEmpty { "OK" }}\r\n")
                    for (i in 0 until res.headers.size) {
                        val name = res.headers.name(i)
                        val lower = name.lowercase(Locale.ROOT)
                        if (lower in SKIP_RESPONSE_HEADERS) continue
                        if (lower == "content-length" && streamChunked) continue
                        val value = if (lower == "set-cookie") {
                            val rawSetCookie = res.headers.value(i)
                            inspectSessionSetCookie(rawSetCookie)?.let { updated ->
                                onSessionCookie?.invoke(updated.ifEmpty { null })
                            }
                            stripSecureAttribute(rawSetCookie)
                        } else {
                            res.headers.value(i)
                        }
                        append("$name: $value\r\n")
                    }
                    if (streamChunked) {
                        append("Transfer-Encoding: chunked\r\n")
                    } else {
                        append("Content-Length: $contentLength\r\n")
                    }
                    append("Connection: close\r\n\r\n")
                }
                output.write(head.toByteArray(Charsets.ISO_8859_1))
                output.flush()

                if (method != "HEAD" && resBody != null) {
                    val src = resBody.byteStream()
                    val buf = ByteArray(if (streamChunked) 4096 else 16 * 1024)
                    while (true) {
                        val n = src.read(buf)
                        if (n == -1) break
                        if (streamChunked) {
                            output.write("${Integer.toHexString(n)}\r\n".toByteArray(Charsets.ISO_8859_1))
                            output.write(buf, 0, n)
                            output.write("\r\n".toByteArray(Charsets.ISO_8859_1))
                            output.flush()
                        } else {
                            output.write(buf, 0, n)
                        }
                    }
                    if (streamChunked) {
                        output.write("0\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
                    }
                    output.flush()
                }
            }
        } catch (err: Exception) {
            writeSimple(output, 502, "Bad Gateway", "Upstream error: ${err.message ?: "unreachable"}")
        }
    }

    private fun handleWebSocket(
        socket: Socket,
        input: BufferedInputStream,
        output: OutputStream,
        rawTarget: String,
        headers: Map<String, List<String>>,
        rawCookies: String,
    ) {
        val wsKey = headers["sec-websocket-key"]?.firstOrNull()
        if (wsKey.isNullOrBlank()) {
            writeSimple(output, 400, "Bad Request", "Missing Sec-WebSocket-Key")
            return
        }
        val wsUpstreamBase = when {
            profile.server.startsWith("https://", ignoreCase = true) -> "wss://" + profile.server.substring(8)
            profile.server.startsWith("http://", ignoreCase = true) -> "ws://" + profile.server.substring(7)
            else -> profile.server
        }
        val forwardHeaders = LinkedHashMap<String, String>()
        val upstreamCookie = stripCookie(rawCookies, BRIDGE_COOKIE)
        if (upstreamCookie.isNotEmpty()) forwardHeaders["Cookie"] = upstreamCookie
        if (!profile.gateKey.isNullOrBlank()) forwardHeaders[TrustPin.API_GATE_HEADER] = profile.gateKey
        forwardHeaders["Origin"] = profile.server
        headers["sec-websocket-protocol"]?.firstOrNull()?.let { forwardHeaders["Sec-WebSocket-Protocol"] = it }
        headers["user-agent"]?.firstOrNull()?.let { forwardHeaders["User-Agent"] = it }

        WebSocketRelay.relay(
            clientSocket = socket,
            input = input,
            output = output,
            wsClient = streamClient,
            upstreamUrl = "$wsUpstreamBase$rawTarget",
            wsKey = wsKey,
            headers = forwardHeaders,
        )
    }

    private fun readRequestBody(
        method: String,
        headers: Map<String, List<String>>,
        input: BufferedInputStream,
    ): ByteArray? {
        if (method == "GET" || method == "HEAD" || method == "OPTIONS") return null
        val te = headers["transfer-encoding"]?.joinToString(",")?.lowercase(Locale.ROOT).orEmpty()
        if (te.contains("chunked")) {
            val out = ByteArrayOutputStream()
            while (true) {
                val sizeLine = readLineCrlf(input) ?: break
                val size = sizeLine.substringBefore(';').trim().toIntOrNull(16) ?: break
                if (size == 0) {
                    readLineCrlf(input)
                    break
                }
                if (out.size() + size > MAX_UPLOAD_BYTES) throw IOException("Request body too large")
                val chunk = ByteArray(size)
                var read = 0
                while (read < size) {
                    val n = input.read(chunk, read, size - read)
                    if (n == -1) throw IOException("Unexpected EOF in chunked body")
                    read += n
                }
                out.write(chunk)
                readLineCrlf(input) // trailing CRLF
            }
            return out.toByteArray()
        }
        val len = headers["content-length"]?.firstOrNull()?.toLongOrNull() ?: return null
        if (len <= 0L) return ByteArray(0)
        if (len > MAX_UPLOAD_BYTES) throw IOException("Request body too large")
        val buf = ByteArray(len.toInt())
        var off = 0
        while (off < buf.size) {
            val n = input.read(buf, off, buf.size - off)
            if (n == -1) throw IOException("Unexpected EOF reading request body")
            off += n
        }
        return buf
    }

    private fun openAssetOrNull(path: String): InputStream? = try {
        assets.open(path)
    } catch (_: IOException) {
        null
    }

    private fun randomToken(): String {
        val bytes = ByteArray(32)
        random.nextBytes(bytes)
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }

    companion object {
        private const val BRIDGE_COOKIE = "_jarvy_bridge"
        private const val MAX_UPLOAD_BYTES = 100 * 1024 * 1024

        private val METHODS_REQUIRING_BODY = setOf("POST", "PUT", "PATCH")
        private val SKIP_REQUEST_HEADERS = setOf(
            "host", "connection", "keep-alive", "proxy-connection", "transfer-encoding",
            "te", "trailer", "upgrade", "content-length", "cookie", "accept-encoding",
        )
        private val SKIP_RESPONSE_HEADERS = setOf(
            "connection", "keep-alive", "proxy-connection", "transfer-encoding",
            "te", "trailer", "upgrade", "content-encoding",
        )

        private fun constantTimeEquals(a: String?, b: String?): Boolean {
            if (a == null || b == null) return false
            val da = MessageDigest.getInstance("SHA-256").digest(a.toByteArray(Charsets.UTF_8))
            val db = MessageDigest.getInstance("SHA-256").digest(b.toByteArray(Charsets.UTF_8))
            return MessageDigest.isEqual(da, db)
        }

        private fun extractCookie(cookieHeader: String, name: String): String? {
            if (cookieHeader.isEmpty()) return null
            for (part in cookieHeader.split(';')) {
                val trimmed = part.trim()
                val eq = trimmed.indexOf('=')
                if (eq > 0 && trimmed.substring(0, eq).trim() == name) {
                    return trimmed.substring(eq + 1).trim()
                }
            }
            return null
        }

        private fun stripCookie(cookieHeader: String, name: String): String {
            if (cookieHeader.isEmpty()) return ""
            return cookieHeader.split(';')
                .map { it.trim() }
                .filter { part ->
                    val eq = part.indexOf('=')
                    eq > 0 && part.substring(0, eq).trim() != name
                }
                .joinToString("; ")
        }

        private fun stripSecureAttribute(cookieLine: String): String =
            cookieLine.replace(Regex(";\\s*secure\\b", RegexOption.IGNORE_CASE), "")

        private fun extractSessionCookiePair(cookieHeader: String): String? {
            for (part in cookieHeader.split(';')) {
                val trimmed = part.trim()
                val eq = trimmed.indexOf('=')
                if (eq > 0) {
                    val name = trimmed.substring(0, eq).trim()
                    val value = trimmed.substring(eq + 1).trim()
                    if (name.startsWith("jarvy_session_") && value.isNotEmpty()) return "$name=$value"
                }
            }
            return null
        }

        /** Returns non-empty `name=value` when a Jarvy session cookie is set, `""` when cleared, or null for other cookies. */
        private fun inspectSessionSetCookie(setCookieHeader: String): String? {
            val first = setCookieHeader.substringBefore(';').trim()
            val eq = first.indexOf('=')
            if (eq <= 0) return null
            val name = first.substring(0, eq).trim()
            if (!name.startsWith("jarvy_session_")) return null
            val value = first.substring(eq + 1).trim()
            val expired = value.isEmpty() || Regex("max-age\\s*=\\s*0\\b", RegexOption.IGNORE_CASE).containsMatchIn(setCookieHeader)
            return if (expired) "" else "$name=$value"
        }

        private fun normalizeAssetPath(path: String): String {
            val segments = path.split('/').filter { it.isNotEmpty() && it != "." }
            val safe = mutableListOf<String>()
            for (seg in segments) {
                if (seg == "..") {
                    if (safe.isNotEmpty()) safe.removeAt(safe.lastIndex)
                } else {
                    safe.add(seg)
                }
            }
            return safe.joinToString("/")
        }

        private fun mimeType(path: String): String = when (path.substringAfterLast('.', "").lowercase(Locale.ROOT)) {
            "html" -> "text/html; charset=utf-8"
            "js", "mjs" -> "text/javascript; charset=utf-8"
            "css" -> "text/css; charset=utf-8"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "ico" -> "image/x-icon"
            "woff" -> "font/woff"
            "woff2" -> "font/woff2"
            "json" -> "application/json; charset=utf-8"
            "webmanifest" -> "application/manifest+json; charset=utf-8"
            else -> "application/octet-stream"
        }

        private fun readLineCrlf(input: BufferedInputStream): String? {
            val out = ByteArrayOutputStream(128)
            var prev = -1
            while (true) {
                val b = input.read()
                if (b == -1) return if (out.size() == 0) null else out.toString("ISO-8859-1")
                if (b == '\n'.code) {
                    val bytes = out.toByteArray()
                    val end = if (prev == '\r'.code && bytes.isNotEmpty()) bytes.size - 1 else bytes.size
                    return String(bytes, 0, end, Charsets.ISO_8859_1)
                }
                out.write(b)
                prev = b
                if (out.size() > 16 * 1024) throw IOException("Header line too long")
            }
        }

        private fun writeSimple(output: OutputStream, status: Int, reason: String, body: String) {
            val bytes = body.toByteArray(Charsets.UTF_8)
            val head = "HTTP/1.1 $status $reason\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
            output.write(head.toByteArray(Charsets.ISO_8859_1))
            output.write(bytes)
            output.flush()
        }
    }
}
