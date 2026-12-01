import { useEffect, useState } from "react";
import { BellIcon, BellOffIcon, QrCodeIcon, SmartphoneIcon } from "lucide-react";
import type { MobilePairingInfo } from "../../contract/desktop";
import { desktop, mobile, serverOrigin } from "../desktop";
import { t } from "../i18n";
import { Button } from "../components/ui/button";

/** Settings → Security card for one-scan Jarvy Mobile pairing (Desktop) or server & push controls (Mobile). */
export function MobilePairingSection() {
  const [pairing, setPairing] = useState<MobilePairingInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const desktopClient = desktop();
  const mobileClient = mobile();
  const [pushOn, setPushOn] = useState(() => mobileClient?.isPushEnabled?.() ?? true);

  useEffect(() => () => { setPairing(null); }, []);

  if (!desktopClient?.mobilePairing && !mobileClient) return null;

  const showQr = async () => {
    if (!desktopClient?.mobilePairing) return;
    setBusy(true);
    try {
      setPairing(await desktopClient.mobilePairing());
    } finally {
      setBusy(false);
    }
  };

  const togglePush = () => {
    if (!mobileClient?.setPushEnabled) return;
    const next = !pushOn;
    mobileClient.setPushEnabled(next);
    setPushOn(next);
  };

  return <section className="jv-section" aria-labelledby="security-mobile">
    <h3 id="security-mobile" className="jv-section-title">{t("security.mobileSection")}</h3>
    <div className="jv-list jv-env-sandbox">
      {mobileClient ? <>
        <div className="jv-list-row jv-static-row">
          <span className="jv-row-text">
            <strong>{t("security.mobileConnectedTitle")}</strong>
            <span>{serverOrigin()}</span>
          </span>
          <Button type="button" variant="outline" size="sm" onClick={() => mobileClient.switchServer()}>
            <SmartphoneIcon aria-hidden="true"/>{t("security.mobileSwitchServer")}
          </Button>
        </div>
        {mobileClient.setPushEnabled && <div className="jv-list-row jv-static-row">
          <span className="jv-row-text">
            <strong>{t("security.mobilePushTitle")}</strong>
            <span>{t("security.mobilePushHint")}</span>
          </span>
          <Button type="button" variant={pushOn ? "outline" : "ghost"} size="sm" onClick={togglePush}>
            {pushOn ? <BellIcon aria-hidden="true"/> : <BellOffIcon aria-hidden="true"/>}
            {t(pushOn ? "security.enabled" : "security.disabled")}
          </Button>
        </div>}
      </> : <>
        <div className="jv-list-row jv-static-row">
          <span className="jv-row-text">
            <strong>{t("security.mobilePairTitle")}</strong>
            <span>{t("security.mobilePairHint")}</span>
          </span>
          {!pairing ? (
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void showQr()}>
              <QrCodeIcon aria-hidden="true"/>{t("security.mobileShowQr")}
            </Button>
          ) : (
            <Button type="button" variant="ghost" size="sm" onClick={() => setPairing(null)}>
              {t("security.mobileHideQr")}
            </Button>
          )}
        </div>

        {pairing && <div className="jv-list-row jv-static-row jv-env-details">
          <p className="jv-hint">{t("security.mobileQrHint")}</p>
          <div className="jv-sec-qr-wrap">
            <img
              className="jv-sec-qr"
              src={`data:image/svg+xml;utf8,${encodeURIComponent(pairing.qrSvg)}`}
              alt={t("security.mobileQrAlt")}
              width={196}
              height={196}
            />
            <div className="jv-sec-setup-meta">
              <span className="jv-hint">{t("security.mobileQrServer")}</span>
              <code className="jv-sec-secret">{pairing.server}</code>
              {pairing.fingerprint && <>
                <span className="jv-hint">{t("security.mobileQrFingerprint")}</span>
                <code className="jv-sec-secret">{pairing.fingerprint.slice(0, 16)}…{pairing.fingerprint.slice(-8)}</code>
              </>}
              {pairing.hasGateKey && <span className="jv-hint">{t("security.mobileQrGateIncluded")}</span>}
            </div>
          </div>
        </div>}
      </>}
    </div>
  </section>;
}
