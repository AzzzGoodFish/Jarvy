import { useState, type FormEvent } from "react";
import { api } from "../api";
import type { DevicePairingToken } from "../../contract/device";
import { t } from "../i18n";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { useAction } from "../action";
import { serverOrigin } from "../desktop";
import { MachineKeyLine } from "./MachineKey";

const shQuote = (value: string) => /^[A-Za-z0-9._:@/+=-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
const psQuote = (value: string) => /^[A-Za-z0-9._:@/+=-]+$/.test(value) ? value : `'${value.replaceAll("'", "''")}'`;

/** Onboarding cards for adding a compute node (`jarvy-node`, A115) or remote host (`jarvy-agent` / Desktop App, A111). */
export function DeviceConnect({ mode }: { mode: "compute" | "host" }) {
  const origin = serverOrigin();
  const [deviceName, setDeviceName] = useState("");
  const [pairing, setPairing] = useState<DevicePairingToken | null>(null);
  const { busy, error, setError, run: act } = useAction<"issue" | "revoke">();

  const issue = (event?: FormEvent) => {
    event?.preventDefault();
    void act("issue", async () => {
      if (pairing) await api.revokeDevicePairingToken(pairing.id).catch(() => {});
      setPairing(await api.createDevicePairingToken({ ...(deviceName.trim() ? { name: deviceName.trim() } : {}) }));
    });
  };
  const revoke = () => {
    if (!pairing) return;
    void act("revoke", async () => {
      await api.revokeDevicePairingToken(pairing.id);
      setPairing(null);
      setError("");
    });
  };

  const curlFlag = origin.startsWith("https:") && pairing?.fingerprint ? "-kfsSL" : "-fsSL";
  const tokenHeader = pairing ? `-H "X-Pairing-Token: ${pairing.token}"` : "";

  if (mode === "compute") {
    const installNodeSh = [
      `curl ${curlFlag} ${tokenHeader} "${origin}/api/devices/install-node.sh" | sh -s --`,
      `--server ${origin}`,
      pairing ? `--token ${pairing.token}` : "",
      pairing?.fingerprint ? `--fingerprint ${pairing.fingerprint}` : "",
      pairing?.name ? `--name ${shQuote(pairing.name)}` : "",
    ].filter(Boolean).join(" ");
    const existingJoin = [
      `jarvy-node join ${origin}`,
      pairing ? `--token ${pairing.token}` : "",
      pairing?.fingerprint ? `--fingerprint ${pairing.fingerprint}` : "",
      pairing?.name ? `--name ${shQuote(pairing.name)}` : "",
    ].filter(Boolean).join(" ");

    return <div className="jv-list jv-machine-detail">
      <div className="jv-list-row jv-static-row jv-secret-details jv-device-connect">
        <h4 className="jv-secret-heading">{t("devices.nodeQuickTitle")}</h4>
        <p className="jv-hint">{t("devices.nodeQuickHint")}</p>
        <form className="jv-secret-edit jv-machine-edit" onSubmit={issue}>
          <label className="jv-field"><span>{t("devices.nodeNameLabel")}</span>
            <Input value={deviceName} onChange={e => setDeviceName(e.target.value)} maxLength={40} placeholder={t("devices.agentNamePlaceholder")}/></label>
          <div className="jv-secret-actions">
            <Button type="submit" className="jv-primary" size="sm" disabled={busy}>
              {t(pairing ? "devices.agentRegenerate" : "devices.agentGenerate")}
            </Button>
            {pairing && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={revoke}>
              {t("devices.agentRevoke")}
            </Button>}
          </div>
        </form>
        {error && <p className="jv-note-error" role="alert">{error}</p>}
        {pairing && <>
          <p className="jv-hint">{t("devices.agentTokenMeta")}</p>
          <h4 className="jv-secret-heading">{t("devices.nodeInstallOneLine")}</h4>
          <MachineKeyLine publicKey={installNodeSh}/>
          <h4 className="jv-secret-heading">{t("devices.nodeAlreadyInstalled")}</h4>
          <MachineKeyLine publicKey={existingJoin}/>
          <p className="jv-hint">{t("devices.nodeLifecycleHint")}</p>
        </>}
        <p className="jv-hint">{t("devices.nodeVmHint")}</p>
      </div>
    </div>;
  }

  const shParts = [
    `curl ${curlFlag} ${tokenHeader} "${origin}/api/devices/install.sh" | sh -s --`,
    `--server ${origin}`,
    pairing ? `--token ${pairing.token}` : "",
    pairing?.fingerprint ? `--fingerprint ${pairing.fingerprint}` : "",
    pairing?.name ? `--name ${shQuote(pairing.name)}` : "",
  ].filter(Boolean).join(" ");
  const psParts = [
    `& ([scriptblock]::Create((curl.exe ${curlFlag} ${tokenHeader} "${origin}/api/devices/install.ps1" | Out-String)))`,
    `-Server ${origin}`,
    pairing ? `-Token ${pairing.token}` : "",
    pairing?.fingerprint ? `-Fingerprint ${pairing.fingerprint}` : "",
    pairing?.name ? `-Name ${psQuote(pairing.name)}` : "",
  ].filter(Boolean).join(" ");

  return <div className="jv-list jv-machine-detail">
    <div className="jv-list-row jv-static-row jv-secret-details jv-device-connect">
      <h4 className="jv-secret-heading">{t("devices.agentQuickTitle")}</h4>
      <p className="jv-hint">{t("devices.agentQuickHint")}</p>
      <form className="jv-secret-edit jv-machine-edit" onSubmit={issue}>
        <label className="jv-field"><span>{t("devices.agentNameLabel")}</span>
          <Input value={deviceName} onChange={e => setDeviceName(e.target.value)} maxLength={40} placeholder={t("devices.agentNamePlaceholder")}/></label>
        <div className="jv-secret-actions">
          <Button type="submit" className="jv-primary" size="sm" disabled={busy}>
            {t(pairing ? "devices.agentRegenerate" : "devices.agentGenerate")}
          </Button>
          {pairing && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={revoke}>
            {t("devices.agentRevoke")}
          </Button>}
        </div>
      </form>
      {error && <p className="jv-note-error" role="alert">{error}</p>}
      {pairing && <>
        <p className="jv-hint">{t("devices.agentTokenMeta")}</p>
        <h4 className="jv-secret-heading">{t("devices.connectOther")}</h4>
        <MachineKeyLine publicKey={shParts}/>
        <h4 className="jv-secret-heading">{t("devices.connectWindows")}</h4>
        <MachineKeyLine publicKey={psParts}/>
        <p className="jv-hint">{t("devices.agentLifecycleHint")}</p>
      </>}
    </div>
    <div className="jv-list-row jv-static-row jv-secret-details jv-device-connect">
      <h4 className="jv-secret-heading">{t("devices.desktopAppTitle")}</h4>
      <p className="jv-hint">{t("devices.desktopAppHint")}</p>
    </div>
  </div>;
}
