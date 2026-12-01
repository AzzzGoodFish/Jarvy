package com.goodfish.jarvy

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.OutputStream
import java.net.Socket
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** RFC 6455 loopback WebSocket relay connecting WebView (`ws://127.0.0.1`) to Jarvy upstream (`wss://...`)
 * over pinned TLS + `X-Jarvy-Gate` (used by interactive xterm.js terminals). */
object WebSocketRelay {
    private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

    fun relay(
        clientSocket: Socket,
        input: BufferedInputStream,
        output: OutputStream,
        wsClient: OkHttpClient,
        upstreamUrl: String,
        wsKey: String,
        headers: Map<String, String>,
    ) {
        val reqBuilder = Request.Builder().url(upstreamUrl)
        for ((k, v) in headers) reqBuilder.header(k, v)

        val openLatch = CountDownLatch(1)
        val opened = AtomicBoolean(false)
        val closed = AtomicBoolean(false)
        var selectedProtocol: String? = null
        var openErrorCode = 502
        val writeLock = Any()

        fun writeLocalFrame(opcode: Int, payload: ByteArray) {
            if (closed.get()) return
            synchronized(writeLock) {
                if (closed.get()) return
                try {
                    output.write(0x80 or (opcode and 0x0F))
                    val len = payload.size
                    when {
                        len < 126 -> output.write(len)
                        len <= 0xFFFF -> {
                            output.write(126)
                            output.write((len ushr 8) and 0xFF)
                            output.write(len and 0xFF)
                        }
                        else -> {
                            output.write(127)
                            val longLen = len.toLong()
                            for (shift in 56 downTo 0 step 8) {
                                output.write(((longLen ushr shift) and 0xFFL).toInt())
                            }
                        }
                    }
                    if (len > 0) output.write(payload)
                    output.flush()
                } catch (_: Exception) {
                    closed.set(true)
                }
            }
        }

        val upstreamWs = wsClient.newWebSocket(
            reqBuilder.build(),
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    selectedProtocol = response.header("Sec-WebSocket-Protocol")
                    opened.set(true)
                    openLatch.countDown()
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    writeLocalFrame(0x1, text.toByteArray(Charsets.UTF_8))
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    writeLocalFrame(0x2, bytes.toByteArray())
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    val reasonBytes = reason.toByteArray(Charsets.UTF_8)
                    val payload = ByteArray(2 + reasonBytes.size)
                    payload[0] = ((code ushr 8) and 0xFF).toByte()
                    payload[1] = (code and 0xFF).toByte()
                    System.arraycopy(reasonBytes, 0, payload, 2, reasonBytes.size)
                    writeLocalFrame(0x8, payload)
                    closed.set(true)
                    webSocket.close(code, reason)
                    try { clientSocket.close() } catch (_: Exception) {}
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    closed.set(true)
                    try { clientSocket.close() } catch (_: Exception) {}
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    openErrorCode = response?.code ?: 502
                    closed.set(true)
                    openLatch.countDown()
                    try { clientSocket.close() } catch (_: Exception) {}
                }
            },
        )

        val didWait = openLatch.await(15, TimeUnit.SECONDS)
        if (!didWait || !opened.get()) {
            upstreamWs.cancel()
            val statusLine = "HTTP/1.1 $openErrorCode Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            try {
                output.write(statusLine.toByteArray(Charsets.ISO_8859_1))
                output.flush()
            } catch (_: Exception) {}
            return
        }

        val acceptKey = Base64.getEncoder().encodeToString(
            MessageDigest.getInstance("SHA-1").digest((wsKey + WS_GUID).toByteArray(Charsets.ISO_8859_1)),
        )
        val upgradeRes = buildString {
            append("HTTP/1.1 101 Switching Protocols\r\n")
            append("Upgrade: websocket\r\n")
            append("Connection: Upgrade\r\n")
            append("Sec-WebSocket-Accept: $acceptKey\r\n")
            if (!selectedProtocol.isNullOrBlank()) {
                append("Sec-WebSocket-Protocol: $selectedProtocol\r\n")
            }
            append("\r\n")
        }
        synchronized(writeLock) {
            output.write(upgradeRes.toByteArray(Charsets.ISO_8859_1))
            output.flush()
        }

        // Read RFC 6455 frames from WebView and forward to upstream OkHttp WebSocket.
        var fragOpcode = -1
        val fragBuffer = ByteArrayOutputStream()
        try {
            while (!closed.get()) {
                val b0 = input.read()
                if (b0 == -1) break
                val b1 = input.read()
                if (b1 == -1) break

                val fin = (b0 and 0x80) != 0
                val opcode = b0 and 0x0F
                val masked = (b1 and 0x80) != 0
                var length = (b1 and 0x7F).toLong()

                if (length == 126L) {
                    val hi = readByte(input)
                    val lo = readByte(input)
                    length = ((hi shl 8) or lo).toLong()
                } else if (length == 127L) {
                    length = 0L
                    for (i in 0 until 8) {
                        length = (length shl 8) or readByte(input).toLong()
                    }
                }
                if (length < 0 || length > 16 * 1024 * 1024) break

                val maskKey = if (masked) readFully(input, 4) else null
                val payload = readFully(input, length.toInt())
                if (maskKey != null) {
                    for (i in payload.indices) {
                        payload[i] = (payload[i].toInt() xor maskKey[i and 3].toInt()).toByte()
                    }
                }

                when (opcode) {
                    0x8 -> { // Close
                        val code = if (payload.size >= 2) {
                            ((payload[0].toInt() and 0xFF) shl 8) or (payload[1].toInt() and 0xFF)
                        } else 1000
                        val reason = if (payload.size > 2) String(payload, 2, payload.size - 2, Charsets.UTF_8) else ""
                        upstreamWs.close(code, reason)
                        break
                    }
                    0x9 -> writeLocalFrame(0xA, payload) // Ping -> Pong
                    0xA -> { /* Pong */ }
                    0x1, 0x2 -> {
                        if (fin) {
                            if (opcode == 0x1) upstreamWs.send(String(payload, Charsets.UTF_8))
                            else upstreamWs.send(payload.toByteString())
                        } else {
                            fragOpcode = opcode
                            fragBuffer.reset()
                            fragBuffer.write(payload)
                        }
                    }
                    0x0 -> { // Continuation
                        if (fragOpcode != -1) {
                            fragBuffer.write(payload)
                            if (fin) {
                                val combined = fragBuffer.toByteArray()
                                if (fragOpcode == 0x1) upstreamWs.send(String(combined, Charsets.UTF_8))
                                else upstreamWs.send(combined.toByteString())
                                fragOpcode = -1
                                fragBuffer.reset()
                            }
                        }
                    }
                }
            }
        } catch (_: Exception) {
            // Socket closed or EOF
        } finally {
            closed.set(true)
            upstreamWs.close(1000, "")
        }
    }

    private fun readByte(input: BufferedInputStream): Int {
        val v = input.read()
        if (v == -1) throw EOFException()
        return v
    }

    private fun readFully(input: BufferedInputStream, length: Int): ByteArray {
        val buf = ByteArray(length)
        var off = 0
        while (off < length) {
            val n = input.read(buf, off, length - off)
            if (n == -1) throw EOFException()
            off += n
        }
        return buf
    }
}
