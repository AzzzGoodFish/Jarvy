import { useMemo, useState, type FormEvent } from "react";
import { KeyRoundIcon, UserPenIcon } from "lucide-react";
import { evaluatePasswordStrength } from "../../contract/security";
import { api } from "../api";
import { errorText } from "../errors";
import { t } from "../i18n";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";

interface Props {
  username: string;
  totpEnabled: boolean;
  onUpdated: (notice: string) => Promise<void>;
}

/** Settings → Security → Account credentials: username & password rotation with live strength policy feedback (A115). */
export function CredentialsSection({ username, totpEnabled, onUpdated }: Props) {
  const [mode, setMode] = useState<"idle" | "password" | "username">("idle");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [newUsername, setNewUsername] = useState("");
  const [totp, setTotp] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const strength = useMemo(() => evaluatePasswordStrength(newPassword, username), [newPassword, username]);

  const reset = () => {
    setMode("idle");
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setNewUsername("");
    setTotp("");
    setError(null);
  };

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (newPassword !== confirmPassword) {
      setError(t("security.passwordMismatch"));
      return;
    }
    if (!strength.valid) {
      setError(t("security.passwordPolicyHint"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.changePassword(currentPassword, newPassword, totpEnabled ? totp.trim() : undefined);
      reset();
      await onUpdated(t("security.passwordChangedNotice", { count: res.revokedOtherSessions }));
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  const submitUsername = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.changeUsername(currentPassword, newUsername.trim(), totpEnabled ? totp.trim() : undefined);
      reset();
      await onUpdated(t("security.usernameChangedNotice", { username: res.username, count: res.revokedOtherSessions }));
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  return <section className="jv-section" aria-labelledby="security-credentials">
    <h3 id="security-credentials" className="jv-section-title">{t("security.credentialsSection")}</h3>
    <div className="jv-list jv-env-sandbox">
      <div className="jv-list-row jv-static-row jv-env-fact">
        <span>{t("security.currentUsername")}</span>
        <code>{username || "—"}</code>
      </div>

      {mode === "idle" && <div className="jv-list-row jv-static-row jv-env-details">
        <div className="jv-sec-actions">
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { setMode("password"); setError(null); }}>
            <KeyRoundIcon aria-hidden="true"/>{t("security.changePassword")}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setMode("username"); setNewUsername(username); setError(null); }}>
            <UserPenIcon aria-hidden="true"/>{t("security.changeUsername")}
          </Button>
        </div>
      </div>}

      {mode === "password" && <div className="jv-list-row jv-static-row jv-env-details">
        <p className="jv-hint">{t("security.credentialRotateHint")}</p>
        <form className="jv-sec-form" onSubmit={e => void submitPassword(e)}>
          <label className="jv-field"><span>{t("security.currentPassword")}</span>
            <Input type="password" required value={currentPassword} onChange={e => setCurrentPassword(e.target.value)} autoComplete="current-password"/></label>
          <label className="jv-field"><span>{t("security.newPassword")}</span>
            <Input type="password" required value={newPassword} onChange={e => setNewPassword(e.target.value)} autoComplete="new-password"/></label>
          {newPassword.length > 0 && <div className="jv-sec-strength" data-level={strength.level}>
            <div className="jv-sec-strength-bar"><span style={{ width: `${Math.max(15, (strength.score / 4) * 100)}%` }}/></div>
            <span className="jv-sec-strength-label">{t(`security.strength.${strength.level}`)}</span>
          </div>}
          <p className="jv-hint">{t("security.passwordPolicyHint")}</p>
          <label className="jv-field"><span>{t("security.confirmNewPassword")}</span>
            <Input type="password" required value={confirmPassword} onChange={e => setConfirmPassword(e.target.value)} autoComplete="new-password"/></label>
          {totpEnabled && <label className="jv-field"><span>{t("security.totpOrRecovery")}</span>
            <Input required value={totp} onChange={e => setTotp(e.target.value)} autoComplete="one-time-code" placeholder="123456"/></label>}
          <div className="jv-sec-actions">
            <Button type="submit" size="sm" disabled={busy}>{t("security.savePassword")}</Button>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={reset}>{t("security.cancel")}</Button>
          </div>
        </form>
      </div>}

      {mode === "username" && <div className="jv-list-row jv-static-row jv-env-details">
        <p className="jv-hint">{t("security.credentialRotateHint")}</p>
        <form className="jv-sec-form" onSubmit={e => void submitUsername(e)}>
          <label className="jv-field"><span>{t("security.newUsername")}</span>
            <Input required value={newUsername} onChange={e => setNewUsername(e.target.value)} autoComplete="username"/></label>
          <label className="jv-field"><span>{t("security.currentPassword")}</span>
            <Input type="password" required value={currentPassword} onChange={e => setCurrentPassword(e.target.value)} autoComplete="current-password"/></label>
          {totpEnabled && <label className="jv-field"><span>{t("security.totpOrRecovery")}</span>
            <Input required value={totp} onChange={e => setTotp(e.target.value)} autoComplete="one-time-code" placeholder="123456"/></label>}
          <div className="jv-sec-actions">
            <Button type="submit" size="sm" disabled={busy}>{t("security.saveUsername")}</Button>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={reset}>{t("security.cancel")}</Button>
          </div>
        </form>
      </div>}
    </div>
    {error && <p className="jv-note-error" role="alert">{error}</p>}
  </section>;
}
