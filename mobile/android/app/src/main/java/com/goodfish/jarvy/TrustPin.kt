package com.goodfish.jarvy

import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayInputStream
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.TrustManager
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

data class ProbeResult(
    val server: String,
    val caPem: String?,
    val fingerprintHex: String?,
)

/** Pinned TLS client builder & first-run Root CA probe matching Desktop/CLI trust pinning (A117). */
object TrustPin {
    const val API_GATE_HEADER = "X-Jarvy-Gate"

    fun buildClient(caPem: String?, readTimeoutMs: Long = 30_000L): OkHttpClient {
        val builder = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .readTimeout(readTimeoutMs, TimeUnit.MILLISECONDS)
            .pingInterval(25, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)

        if (!caPem.isNullOrBlank()) {
            val (sslContext, trustManager) = pinnedSsl(caPem)
            builder.sslSocketFactory(sslContext.socketFactory, trustManager)
        }
        return builder.build()
    }

    fun parseCertificate(raw: ByteArray): X509Certificate {
        val factory = CertificateFactory.getInstance("X.509")
        val cert = factory.generateCertificate(ByteArrayInputStream(raw))
        return cert as X509Certificate
    }

    fun parseCertificate(pem: String): X509Certificate = parseCertificate(pem.toByteArray(Charsets.UTF_8))

    fun toPem(cert: X509Certificate): String {
        val b64 = java.util.Base64.getMimeEncoder(64, "\n".toByteArray(Charsets.US_ASCII))
            .encodeToString(cert.encoded)
        return "-----BEGIN CERTIFICATE-----\n$b64\n-----END CERTIFICATE-----\n"
    }

    fun sha256Hex(cert: X509Certificate): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(cert.encoded)
        return digest.joinToString("") { "%02x".format(it) }
    }

    /** Probes `server` (with optional Stealth API Gate key), fetches and verifies self-signed Root CA if needed. */
    fun probeServer(
        serverOrigin: String,
        gateKey: String?,
        expectedFingerprintHex: String? = null,
    ): ProbeResult {
        val isHttps = serverOrigin.startsWith("https://", ignoreCase = true)

        if (!isHttps) {
            if (expectedFingerprintHex != null) {
                throw IllegalStateException("Expected HTTPS server for pinned certificate fingerprint")
            }
            verifyMeEndpoint(buildClient(null), serverOrigin, gateKey)
            return ProbeResult(server = serverOrigin, caPem = null, fingerprintHex = null)
        }

        // 1. If no self-signed fingerprint was specified, try standard system CAs first.
        if (expectedFingerprintHex == null) {
            try {
                verifyMeEndpoint(buildClient(null), serverOrigin, gateKey)
                return ProbeResult(server = serverOrigin, caPem = null, fingerprintHex = null)
            } catch (err: Exception) {
                if (!isTlsUntrustedError(err)) throw err
            }
        }

        // 2. Fetch Jarvy's self-signed Root CA PEM via `/api/connection/root.crt` (one-shot TOFU probe).
        val rootPem = fetchRootCertificate(serverOrigin, gateKey)
        val cert = parseCertificate(rootPem)
        val actualHex = sha256Hex(cert)
        if (expectedFingerprintHex != null && !actualHex.equals(expectedFingerprintHex, ignoreCase = true)) {
            throw SecurityException("FINGERPRINT_MISMATCH")
        }

        // 3. Verify `/api/me` strictly over a pinned client trusting ONLY that Root CA.
        verifyMeEndpoint(buildClient(rootPem), serverOrigin, gateKey)
        return ProbeResult(server = serverOrigin, caPem = rootPem, fingerprintHex = actualHex)
    }

    private fun verifyMeEndpoint(client: OkHttpClient, serverOrigin: String, gateKey: String?) {
        val req = Request.Builder()
            .url("$serverOrigin/api/me")
            .get()
            .apply { if (!gateKey.isNullOrBlank()) header(API_GATE_HEADER, gateKey) }
            .build()
        client.newCall(req).execute().use { res ->
            if (res.code != 200 && res.code != 401) {
                val hint = if (res.code == 404) "HTTP 404 (check Gate Key if --api-gate is enabled)" else "HTTP ${res.code}"
                throw IllegalStateException(hint)
            }
        }
    }

    /** Fetches `/api/connection/root.crt` during initial trust-on-first-use pairing (never used for normal traffic). */
    private fun fetchRootCertificate(serverOrigin: String, gateKey: String?): String {
        val trustAny = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {}
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
        val ssl = SSLContext.getInstance("TLS").apply {
            init(null, arrayOf<TrustManager>(trustAny), SecureRandom())
        }
        val probeClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .sslSocketFactory(ssl.socketFactory, trustAny)
            .hostnameVerifier { _, _ -> true }
            .build()
        val req = Request.Builder()
            .url("$serverOrigin/api/connection/root.crt")
            .get()
            .apply { if (!gateKey.isNullOrBlank()) header(API_GATE_HEADER, gateKey) }
            .build()
        probeClient.newCall(req).execute().use { res ->
            if (!res.isSuccessful) {
                val hint = if (res.code == 404) "HTTP 404 (check Gate Key if --api-gate is enabled)" else "HTTP ${res.code}"
                throw IllegalStateException(hint)
            }
            val raw = res.body?.bytes() ?: ByteArray(0)
            if (raw.isEmpty()) {
                throw IllegalStateException("Server returned an empty root certificate")
            }
            // `/api/connection/root.crt` serves raw DER bytes (or PEM); CertificateFactory decodes both.
            val cert = parseCertificate(raw)
            return toPem(cert)
        }
    }

    private fun pinnedSsl(caPem: String): Pair<SSLContext, X509TrustManager> {
        val cert = parseCertificate(caPem)
        val ks = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null, null)
            setCertificateEntry("jarvy-root", cert)
        }
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
            init(ks)
        }
        val trustManager = tmf.trustManagers.filterIsInstance<X509TrustManager>().first()
        val sslContext = SSLContext.getInstance("TLS").apply {
            init(null, arrayOf<TrustManager>(trustManager), SecureRandom())
        }
        return sslContext to trustManager
    }

    private fun isTlsUntrustedError(err: Throwable): Boolean {
        var cur: Throwable? = err
        while (cur != null) {
            if (cur is SSLHandshakeException || cur is java.security.cert.CertPathValidatorException) return true
            cur = cur.cause
        }
        return false
    }
}
