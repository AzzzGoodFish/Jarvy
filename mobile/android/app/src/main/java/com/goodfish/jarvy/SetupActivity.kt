package com.goodfish.jarvy

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.ProgressBar
import android.widget.TextView
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.textfield.TextInputEditText
import java.util.concurrent.Executors

/** First-run and switch-server onboarding screen: supports one-scan Desktop QR pairing or manual entry. */
class SetupActivity : AppCompatActivity() {
    private lateinit var config: MobileConfig
    private lateinit var inputServer: TextInputEditText
    private lateinit var inputGateKey: TextInputEditText
    private lateinit var textError: TextView
    private lateinit var btnConnect: MaterialButton
    private lateinit var btnScanQr: MaterialButton
    private lateinit var progress: ProgressBar
    private val worker = Executors.newSingleThreadExecutor()

    private val qrLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == RESULT_OK) {
            val raw = result.data?.getStringExtra(QrScanActivity.EXTRA_QR_URI).orEmpty()
            handlePairingUri(raw)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_setup)
        config = MobileConfig(this)

        val root = findViewById<View>(R.id.setup_scroll)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        inputServer = findViewById(R.id.input_server)
        inputGateKey = findViewById(R.id.input_gate_key)
        textError = findViewById(R.id.text_error)
        btnConnect = findViewById(R.id.btn_connect)
        btnScanQr = findViewById(R.id.btn_scan_qr)
        progress = findViewById(R.id.progress_connect)

        config.load()?.let { existing ->
            inputServer.setText(existing.server)
            if (!existing.gateKey.isNullOrBlank()) inputGateKey.setText(existing.gateKey)
        }

        btnScanQr.setOnClickListener {
            hideError()
            qrLauncher.launch(Intent(this, QrScanActivity::class.java))
        }

        btnConnect.setOnClickListener {
            val origin = MobileConfig.normalizeOrigin(inputServer.text?.toString().orEmpty())
            if (origin == null) {
                showError(getString(R.string.setup_error_invalid_url))
                return@setOnClickListener
            }
            val gateKey = inputGateKey.text?.toString()?.trim()?.takeIf { it.isNotEmpty() }
            probeAndConnect(origin, gateKey, expectedFingerprint = null, autoTrust = false)
        }

        intent.getStringExtra(EXTRA_PAIRING_URI)?.let { handlePairingUri(it) }
    }

    override fun onDestroy() {
        super.onDestroy()
        worker.shutdownNow()
    }

    private fun handlePairingUri(raw: String) {
        val parsed = MobileConfig.parsePairingUri(raw)
        if (parsed == null) {
            showError(getString(R.string.qr_invalid))
            return
        }
        inputServer.setText(parsed.server)
        inputGateKey.setText(parsed.gateKey.orEmpty())
        // When paired via Desktop QR with an explicit fingerprint, auto-trust once SHA-256 matches exactly.
        probeAndConnect(
            origin = parsed.server,
            gateKey = parsed.gateKey,
            expectedFingerprint = parsed.fingerprint,
            autoTrust = parsed.fingerprint != null,
        )
    }

    private fun probeAndConnect(
        origin: String,
        gateKey: String?,
        expectedFingerprint: String?,
        autoTrust: Boolean,
    ) {
        setBusy(true)
        hideError()
        worker.execute {
            try {
                val probe = TrustPin.probeServer(origin, gateKey, expectedFingerprint)
                runOnUiThread {
                    setBusy(false)
                    if (probe.caPem != null && probe.fingerprintHex != null && !autoTrust) {
                        confirmSelfSignedCert(probe, gateKey)
                    } else {
                        saveAndLaunch(probe, gateKey)
                    }
                }
            } catch (err: Exception) {
                val message = if (err is SecurityException && err.message == "FINGERPRINT_MISMATCH") {
                    getString(R.string.setup_error_fingerprint_mismatch)
                } else {
                    getString(R.string.setup_error_connect, err.message ?: err.javaClass.simpleName)
                }
                runOnUiThread {
                    setBusy(false)
                    showError(message)
                }
            }
        }
    }

    private fun confirmSelfSignedCert(probe: ProbeResult, gateKey: String?) {
        val formatted = MobileConfig.formatFingerprint(probe.fingerprintHex!!)
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.setup_fingerprint_title)
            .setMessage(getString(R.string.setup_fingerprint_body, formatted))
            .setNegativeButton(R.string.setup_cancel, null)
            .setPositiveButton(R.string.setup_trust_continue) { _, _ ->
                saveAndLaunch(probe, gateKey)
            }
            .show()
    }

    private fun saveAndLaunch(probe: ProbeResult, gateKey: String?) {
        config.save(
            ServerProfile(
                server = probe.server,
                caPem = probe.caPem,
                caFingerprint = probe.fingerprintHex,
                gateKey = gateKey,
            ),
        )
        val launch = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
        }
        startActivity(launch)
        finish()
    }

    private fun setBusy(busy: Boolean) {
        btnConnect.isEnabled = !busy
        btnScanQr.isEnabled = !busy
        inputServer.isEnabled = !busy
        inputGateKey.isEnabled = !busy
        btnConnect.setText(if (busy) R.string.setup_probing else R.string.setup_connect)
        progress.visibility = if (busy) View.VISIBLE else View.GONE
    }

    private fun showError(message: String) {
        textError.text = message
        textError.visibility = View.VISIBLE
    }

    private fun hideError() {
        textError.visibility = View.GONE
    }

    companion object {
        const val EXTRA_PAIRING_URI = "pairing_uri"
    }
}
