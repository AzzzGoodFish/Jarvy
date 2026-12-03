import { useEffect, useState } from "react";
import { RefreshCwIcon } from "lucide-react";
import type { CliBackendStatus, ModelConnection } from "../contract/models";
import { api } from "./api";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { errorText } from "./errors";
import { t } from "./i18n";

/** Live probe panel for an official CLI-backed provider (e.g. `agy`): shows binary version, sign-in state,
 * setup command when not logged in, and lets the owner re-check without leaving the connection editor. */
export function CliStatusPanel({ connection, providerName, onRefreshCatalog }: {
  connection?: ModelConnection;
  providerName: string;
  onRefreshCatalog: () => void;
}) {
  const [status, setStatus] = useState<CliBackendStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);

  const connectionId = connection?.id;
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    const refresh = tick > 0;
    const req = connectionId ? api.cliConnectionStatus(connectionId, refresh) : api.cliProviderStatus(providerName, refresh);
    void req
      .then(result => { if (alive) setStatus(result); })
      .catch(reason => { if (alive) setError(errorText(reason, "cli.probeFailed")); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [connectionId, providerName, tick]);

  const ready = Boolean(status?.available && status?.authenticated);
  const badgeState = loading ? "running" : ready ? "connected" : "disconnected";
  const badgeLabel = loading
    ? t("cli.checking")
    : ready
      ? (status?.version ? t("cli.readyVersion", { version: status.version }) : t("status.cliReady"))
      : status?.available
        ? t("cli.loginRequired")
        : t("cli.notInstalled");

  function recheck() {
    setTick(value => value + 1);
    onRefreshCatalog();
  }

  return <section className="jv-auth" aria-label={t("cli.title")}>
    <div className="jv-auth-header">
      <h3>{t("cli.title")}</h3>
      <Badge variant="outline" data-state={badgeState}>{badgeLabel}</Badge>
      <Button type="button" variant="ghost" size="sm" className="ml-auto" disabled={loading} onClick={recheck}>
        <RefreshCwIcon className={loading ? "animate-spin" : undefined}/>{t("cli.recheck")}
      </Button>
    </div>
    <div className="jv-auth-flow">
      {ready && <p className="text-sm text-muted-foreground">{t("cli.readyNote", { binary: status?.binary ?? "agy" })}</p>}
      {!loading && status && !status.available && (
        <p className="text-sm text-muted-foreground">{t("cli.installHint", { binary: status.binary })}</p>
      )}
      {!loading && status?.available && !status.authenticated && (
        <p className="text-sm text-muted-foreground">
          {t("cli.loginHint")}<code>{`${status.binary} login`}</code>
        </p>
      )}
      {(error || (!ready && status?.detail)) && (
        <p role="alert" className="jarvy-model-feedback">{error || status?.detail}</p>
      )}
    </div>
  </section>;
}
