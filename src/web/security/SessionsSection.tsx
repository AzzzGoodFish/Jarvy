import { useState } from "react";
import { GlobeIcon, LogOutIcon, MonitorIcon, RefreshCwIcon, ShieldAlertIcon } from "lucide-react";
import type { ActiveSessionInfo, SecurityStatus } from "../../contract/security";
import { api } from "../api";
import { errorText } from "../errors";
import { t } from "../i18n";
import { Button } from "../components/ui/button";

interface Props {
  status: SecurityStatus;
  busy: boolean;
  onRefresh: () => Promise<void>;
  onNotice: (text: string) => void;
  onError: (text: string) => void;
}

function formatTime(ms: number): string {
  return ms > 0 ? new Date(ms).toLocaleString() : "—";
}

function authBadgeKey(method: ActiveSessionInfo["authMethod"]): "security.authMethod.totp" | "security.authMethod.recovery" | "security.authMethod.password" {
  if (method === "password+totp") return "security.authMethod.totp";
  if (method === "password+recovery") return "security.authMethod.recovery";
  return "security.authMethod.password";
}

/** Settings → Security → Active sessions & runtime transport hardening flags (A112/A115). */
export function SessionsSection({ status, busy, onRefresh, onNotice, onError }: Props) {
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const revokeOne = async (id: string) => {
    setRevokingId(id);
    onError("");
    try {
      await api.revokeSession(id);
      onNotice(t("security.sessionRevoked"));
      await onRefresh();
    } catch (reason) {
      onError(errorText(reason));
    } finally {
      setRevokingId(null);
    }
  };

  const revokeOthers = async () => {
    setRevokingId("__others__");
    onError("");
    try {
      const res = await api.revokeOtherSessions();
      onNotice(t("security.sessionsRevoked", { count: res.revoked }));
      await onRefresh();
    } catch (reason) {
      onError(errorText(reason));
    } finally {
      setRevokingId(null);
    }
  };

  const locked = busy || revokingId !== null;

  return <>
    <section className="jv-section" aria-labelledby="security-sessions">
      <h3 id="security-sessions" className="jv-section-title">
        {t("security.sessionsSection")} ({status.activeSessions})
      </h3>
      <div className="jv-list jv-env-sandbox">
        {status.sessions.map(session => <div key={session.id} className="jv-list-row jv-static-row jv-sec-session-row">
          <div className="jv-sec-session-main">
            <div className="jv-sec-session-title">
              <MonitorIcon size={14} aria-hidden="true"/>
              <strong>{session.clientLabel}</strong>
              {session.current
                ? <span className="jv-sec-pill" data-tone="current">{t("security.sessionCurrent")}</span>
                : <span className="jv-sec-pill" data-tone={session.state}>{t(`security.sessionState.${session.state}`)}</span>}
              <span className="jv-sec-pill">{t(authBadgeKey(session.authMethod))}</span>
              {session.ipChanged && <span className="jv-sec-pill" data-tone="warn">
                <ShieldAlertIcon size={12} aria-hidden="true"/>{t("security.ipChanged")}
              </span>}
            </div>
            <div className="jv-sec-session-meta">
              <span>
                <GlobeIcon size={12} aria-hidden="true"/>{" "}
                <code>{session.ipChanged ? `${session.loginIp} → ${session.lastIp}` : session.lastIp}</code>
                {session.location ? ` · ${session.location}` : ""}
              </span>
              {session.host ? <span>{t("security.sessionHost")}: <code>{session.host}</code></span> : null}
            </div>
            <div className="jv-sec-session-meta">
              <span>{t("security.sessionLastSeen")}: {formatTime(session.lastSeenAt)}</span>
              <span>{t("security.sessionCreated")}: {formatTime(session.createdAt)}</span>
              <span>{t("security.sessionExpires")}: {formatTime(session.expiresAt)}</span>
            </div>
          </div>
          {!session.current && <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={locked}
            onClick={() => void revokeOne(session.id)}
          >
            <LogOutIcon aria-hidden="true"/>{t("security.revokeOne")}
          </Button>}
        </div>)}
        <div className="jv-list-row jv-static-row jv-env-details">
          <div className="jv-sec-actions">
            <Button type="button" variant="outline" size="sm" disabled={locked || status.activeSessions <= 1} onClick={() => void revokeOthers()}>
              <LogOutIcon aria-hidden="true"/>{t("security.revokeOthers")}
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={locked} onClick={() => void onRefresh()}>
              <RefreshCwIcon aria-hidden="true"/>{t("security.refresh")}
            </Button>
          </div>
        </div>
      </div>
    </section>

    <section className="jv-section" aria-labelledby="security-runtime">
      <h3 id="security-runtime" className="jv-section-title">{t("security.runtimeSection")}</h3>
      <div className="jv-list jv-env-sandbox">
        <div className="jv-list-row jv-static-row jv-env-fact">
          <span>{t("security.tlsOnly")}</span>
          <code>{t(status.tlsOnly ? "security.enabled" : "security.disabled")}</code>
        </div>
        <div className="jv-list-row jv-static-row jv-env-fact">
          <span>{t("security.noWeb")}</span>
          <code>{t(status.noWeb ? "security.enabled" : "security.disabled")}</code>
        </div>
        <div className="jv-list-row jv-static-row jv-env-fact">
          <span>{t("security.apiGate")}</span>
          <code>{t(status.apiGate ? "security.enabled" : "security.disabled")}</code>
        </div>
        {status.localWebPort !== null && <div className="jv-list-row jv-static-row jv-env-fact">
          <span>{t("security.localWebPort")}</span>
          <code>127.0.0.1:{status.localWebPort}</code>
        </div>}
        <div className="jv-list-row jv-static-row jv-env-fact">
          <span>{t("security.trustProxy")}</span>
          <code>{t(status.trustProxy ? "security.enabled" : "security.disabled")}</code>
        </div>
      </div>
    </section>
  </>;
}
