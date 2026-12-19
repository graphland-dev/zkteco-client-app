import { AttendanceLogPage } from "@/features/attendance-log";
import { SettingsPage } from "@/features/settings";
import { UsersPage } from "@/features/users";
import { useConfirmation } from "@/hooks/use-confirm";
import { formatCountdown, useConfigLock } from "@/hooks/use-config-lock";
import { useAppTab } from "@/hooks/use-url-search-params";
import { BROWSER_ONLY_MESSAGE, isTauriRuntime } from "@/tauri-runtime";
import {
  Loader2,
  Lock,
  LockOpen,
  Plug,
  PlugZap,
  RefreshCw,
  RotateCcw,
  Save,
  Unplug,
  UploadCloud,
  Webhook,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  connect,
  disconnect,
  getStatus,
  loadConfig,
  refreshInfo,
  resetDevice,
  saveConfig,
  syncAttendances,
  testConnection,
  testWebhook,
} from "./api";
import "./styles.css";
import type {
  ClientConfig,
  ConnectionStatus,
  SyncAttendanceResult,
  TestConnectionResult,
  TestWebhookResult,
} from "./types";

/** What "Load from HMS" will call when the employee list URL is left blank. */
function employeesUrlHint(webhookUrl: string | undefined): string {
  try {
    if (webhookUrl?.trim()) return new URL("attendance-device-users", webhookUrl.trim()).toString();
  } catch {
    // fall through to the generic example
  }
  return "https://api.example.com/hr/attendance-device-users";
}

/** Button content: icon + label, swapped for a spinner while the action runs. */
function ActionLabel({
  icon: Icon,
  label,
  loadingLabel,
  loading,
}: {
  icon: LucideIcon;
  label: string;
  loadingLabel: string;
  loading: boolean;
}) {
  return (
    <span className="btn-content" aria-live="polite">
      {loading ? (
        <Loader2 className="btn-icon animate-spin" aria-hidden />
      ) : (
        <Icon className="btn-icon" aria-hidden />
      )}
      {loading ? loadingLabel : label}
    </span>
  );
}

const EMPTY_CONFIG: ClientConfig = {
  ip: "",
  port: 4370,
  timeout: 10000,
  udpPort: 4000,
  commKey: 0,
  openDoorDelaySec: 3,
  webhookUrl: "",
  webhookSecret: "",
  employeesUrl: "",
};

type BusyAction =
  | "save"
  | "connect"
  | "disconnect"
  | "test"
  | "test-webhook"
  | "refresh"
  | "sync"
  | "reset"
  | null;

function statusLabel(status: ConnectionStatus): string {
  if (status.connected) {
    return `Connected via ${status.connectionType?.toUpperCase() ?? "unknown"}`;
  }
  if (status.reconnecting) return "Reconnecting…";
  if (status.connecting) return "Connecting…";
  if (status.lastError) return "Connection failed";
  return "Disconnected";
}

function statusClass(status: ConnectionStatus): string {
  if (status.connected) return "status-pill connected";
  if (status.lastError) return "status-pill error";
  return "status-pill idle";
}

function DeviceInfoPanel({
  info,
}: {
  info: NonNullable<ConnectionStatus["deviceInfo"]>;
}) {
  return (
    <section className="device-info-panel">
      <div className="panel-header">
        <h2>Device info</h2>
        <p>
          Returned from <code>getInfo()</code> after connect.
        </p>
      </div>
      <dl className="device-info-grid">
        <div>
          <dt>userCounts</dt>
          <dd>{info.userCounts}</dd>
        </div>
        <div>
          <dt>logCounts</dt>
          <dd>{info.logCounts}</dd>
        </div>
        <div>
          <dt>logCapacity</dt>
          <dd>{info.logCapacity}</dd>
        </div>
      </dl>
    </section>
  );
}

export function App() {
  const [config, setConfig] = useState<ClientConfig>(EMPTY_CONFIG);
  const [status, setStatus] = useState<ConnectionStatus>({
    connected: false,
    connecting: false,
    connectionType: null,
    deviceInfo: null,
    lastError: null,
    config: null,
    webhook: {
      enabled: false,
      url: null,
      listening: false,
      passesForwarded: 0,
      lastPassAt: null,
      lastDeliveredAt: null,
      lastError: null,
      recentPasses: [],
    },
    sync: {
      inProgress: false,
      phase: "idle",
      total: 0,
      processed: 0,
      sent: 0,
      failed: 0,
      lastError: null,
    },
  });
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(
    null,
  );
  const [webhookTest, setWebhookTest] = useState<TestWebhookResult | null>(null);
  const [syncResult, setSyncResult] = useState<SyncAttendanceResult | null>(
    null,
  );
  const [busy, setBusy] = useState<BusyAction>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [activeTab, setActiveTab] = useAppTab();
  const { trigger: confirm } = useConfirmation();
  const configLock = useConfigLock();
  const configLocked = configLock.locked;

  const refreshStatus = useCallback(async () => {
    const next = await getStatus();
    setStatus(next);
    return next;
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      try {
        const [savedConfig, currentStatus] = await Promise.all([
          loadConfig(),
          getStatus(),
        ]);
        if (cancelled) return;
        setConfig(savedConfig);

        let status = currentStatus;

        // Wait while sidecar auto-connect / auto attendance sync is in progress.
        if (status.connecting || status.sync.inProgress) {
          setBusy(status.connecting ? "connect" : "sync");
          for (let i = 0; i < 120; i++) {
            await new Promise((r) => setTimeout(r, 250));
            if (cancelled) return;
            status = await getStatus();
            if (status.connecting) {
              setBusy("connect");
              continue;
            }
            if (status.sync.inProgress) {
              setBusy("sync");
              continue;
            }
            break;
          }
          setBusy(null);
        } else if (status.connected && savedConfig.webhookUrl?.trim()) {
          // Connect finished; attendance sync may start a moment later.
          setBusy("sync");
          for (let i = 0; i < 8; i++) {
            await new Promise((r) => setTimeout(r, 250));
            if (cancelled) return;
            status = await getStatus();
            if (status.sync.inProgress) break;
          }
          while (status.sync.inProgress) {
            await new Promise((r) => setTimeout(r, 250));
            if (cancelled) return;
            status = await getStatus();
          }
          setBusy(null);
        }

        setStatus(status);
        if (status.connected) {
          const syncNote =
            status.webhook.enabled && status.webhook.passesForwarded > 0
              ? ` Attendance synced (${status.webhook.passesForwarded} records).`
              : status.webhook.enabled
                ? " Attendance sync finished."
                : "";
          setMessage(
            `Auto-connected to ${status.config?.ip ?? savedConfig.ip} on startup.${syncNote}`,
          );
        } else if (status.lastError) {
          setError(status.lastError);
        }
        setReady(true);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setReady(true);
        }
      }
    }

    bootstrap();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    // Keep polling while disconnected too, so an automatic reconnect shows up.
    const interval = window.setInterval(
      () => {
        refreshStatus().catch(() => undefined);
      },
      status.sync.inProgress ? 500 : 2000,
    );

    return () => window.clearInterval(interval);
  }, [status.connected, status.sync.inProgress, refreshStatus]);

  function updateField<K extends keyof ClientConfig>(
    key: K,
    value: ClientConfig[K],
  ) {
    setConfig((current) => ({ ...current, [key]: value }));
  }

  async function runAction(action: BusyAction, fn: () => Promise<void>) {
    setBusy(action);
    setError(null);
    setMessage(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  if (!isTauriRuntime()) {
    return (
      <div className="app-shell">
        <div className="loading-card">
          <h1>Open the desktop app</h1>
          <p>{BROWSER_ONLY_MESSAGE}</p>
        </div>
      </div>
    );
  }

  if (!ready) {
    return (
      <div className="app-shell">
        <div className="loading-card">
          <div className="spinner" />
          <p>Starting device service…</p>
          {error ? <p className="error-text">{error}</p> : null}
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="app-header">
        <div>
          <p className="eyebrow">Graphland</p>
          <h1>ZKT Client</h1>
          <p className="subtitle">
            Configure your device and verify connectivity.
          </p>
        </div>
        <div className={statusClass(status)}>
          <span className="status-dot" />
          {statusLabel(status)}
        </div>
      </header>

      <nav className="app-tabs" aria-label="Main sections">
        <button
          type="button"
          className={activeTab === "device" ? "tab active" : "tab"}
          onClick={() => setActiveTab("device")}
        >
          Device
        </button>
        <button
          type="button"
          className={activeTab === "users" ? "tab active" : "tab"}
          onClick={() => setActiveTab("users")}
        >
          Users
        </button>
        <button
          type="button"
          className={activeTab === "attendance" ? "tab active" : "tab"}
          onClick={() => setActiveTab("attendance")}
        >
          Attendance
        </button>
        <button
          type="button"
          className={activeTab === "settings" ? "tab active" : "tab"}
          onClick={() => setActiveTab("settings")}
        >
          Settings
        </button>
      </nav>

      {activeTab === "device" && status.deviceInfo ? (
        <DeviceInfoPanel info={status.deviceInfo} />
      ) : null}

      {activeTab === "device" ? (
        <main className="layout">
          <section className="panel">
            <div className="panel-header">
              <h2>Device configuration</h2>
              <p>Settings are saved to your app data folder.</p>
            </div>

            {configLocked ? (
              <p className="lock-note locked">
                <Lock className="btn-icon" aria-hidden />
                <span>
                  Locked so it can't be changed by accident.{" "}
                  <button type="button" className="link-button" onClick={() => setActiveTab("settings")}>
                    Unlock in Settings
                  </button>
                </span>
              </p>
            ) : (
              <p className="lock-note unlocked">
                <LockOpen className="btn-icon" aria-hidden />
                <span>Unlocked. Locks again in {formatCountdown(configLock.secondsLeft)}.</span>
              </p>
            )}

            <form
              className="config-form"
              onSubmit={(event) => {
                event.preventDefault();
                runAction("save", async () => {
                  const saved = await saveConfig(config);
                  setConfig(saved);
                  setMessage("Configuration saved.");
                });
              }}
            >
              <fieldset className="config-fields" disabled={configLocked}>
              <label>
                <span>Device IP</span>
                <input
                  required
                  value={config.ip}
                  onChange={(event) => updateField("ip", event.target.value)}
                  placeholder="192.168.0.153"
                />
              </label>

              <div className="field-grid">
                <label>
                  <span>TCP port</span>
                  <input
                    type="number"
                    value={config.port ?? 4370}
                    onChange={(event) =>
                      updateField("port", Number(event.target.value))
                    }
                  />
                </label>
                <label>
                  <span>Timeout (ms)</span>
                  <input
                    type="number"
                    value={config.timeout ?? 10000}
                    onChange={(event) =>
                      updateField("timeout", Number(event.target.value))
                    }
                  />
                </label>
                <label>
                  <span>UDP port</span>
                  <input
                    type="number"
                    value={config.udpPort ?? 4000}
                    onChange={(event) =>
                      updateField("udpPort", Number(event.target.value))
                    }
                  />
                </label>
                <label>
                  <span>CommKey</span>
                  <input
                    type="number"
                    value={config.commKey ?? 0}
                    onChange={(event) =>
                      updateField("commKey", Number(event.target.value))
                    }
                  />
                </label>
              </div>

              <label>
                <span>Door unlock duration (seconds)</span>
                <input
                  type="number"
                  value={config.openDoorDelaySec ?? 3}
                  onChange={(event) =>
                    updateField("openDoorDelaySec", Number(event.target.value))
                  }
                />
              </label>

              <label>
                <span>Webhook URL</span>
                <input
                  type="url"
                  value={config.webhookUrl ?? ""}
                  onChange={(event) =>
                    updateField("webhookUrl", event.target.value)
                  }
                  placeholder="https://api.example.com/attendance/pass"
                />
              </label>
              <label>
                <span>Employee list URL (optional)</span>
                <input
                  type="url"
                  value={config.employeesUrl ?? ""}
                  onChange={(event) =>
                    updateField("employeesUrl", event.target.value)
                  }
                  placeholder={employeesUrlHint(config.webhookUrl)}
                />
                <p className="field-hint">
                  Used by "Load from HMS" on the Users tab. Leave blank to use the address next to
                  the webhook URL. The webhook secret is sent with it.
                </p>
              </label>
              <label>
                <span>Webhook secret</span>
                <input
                  type="password"
                  value={config.webhookSecret ?? ""}
                  onChange={(event) =>
                    updateField("webhookSecret", event.target.value)
                  }
                  placeholder="Optional bearer token"
                  autoComplete="off"
                />
              </label>
              </fieldset>

              <div className="button-row">
                <button
                  type="submit"
                  className="secondary"
                  disabled={busy !== null || configLocked}
                >
                  <ActionLabel icon={Save} label="Save configuration" loadingLabel="Saving…" loading={busy === "save"} />
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={busy !== null}
                  onClick={() =>
                    runAction("test", async () => {
                      const result = await testConnection(config);
                      setTestResult(result);
                      if (result.ok) {
                        setMessage(
                          `Test succeeded over ${result.connectionType?.toUpperCase()} in ${result.durationMs} ms.`,
                        );
                      } else {
                        setError(result.error ?? "Connection test failed.");
                      }
                    })
                  }
                >
                  <ActionLabel icon={PlugZap} label="Test connection" loadingLabel="Testing…" loading={busy === "test"} />
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={busy !== null || !config.webhookUrl?.trim()}
                  title={
                    config.webhookUrl?.trim()
                      ? "Check that HMS is up and accepts the secret"
                      : "Enter a webhook URL first"
                  }
                  onClick={() =>
                    runAction("test-webhook", async () => {
                      setWebhookTest(null);
                      setWebhookTest(
                        await testWebhook(config.webhookUrl ?? "", config.webhookSecret),
                      );
                    })
                  }
                >
                  <ActionLabel icon={Webhook} label="Test webhook" loadingLabel="Testing…" loading={busy === "test-webhook"} />
                </button>
              </div>
            </form>
          </section>

          <section className="panel">
            <div className="panel-header">
              <h2>Connection status</h2>
              <p>Keep a live session open or run a one-off test.</p>
            </div>

            <div className="status-card">
              <dl>
                <div>
                  <dt>State</dt>
                  <dd>{status.connected ? "Connected" : "Not connected"}</dd>
                </div>
                <div>
                  <dt>Transport</dt>
                  <dd>{status.connectionType?.toUpperCase() ?? "—"}</dd>
                </div>
                <div>
                  <dt>Device IP</dt>
                  <dd>{status.config?.ip ?? config.ip}</dd>
                </div>
                <div>
                  <dt>Webhook</dt>
                  <dd>
                    {!status.webhook.enabled
                      ? "Not configured"
                      : status.webhook.listening
                        ? "Listening"
                        : "Configured"}
                  </dd>
                </div>
              </dl>
            </div>

            {status.lastError ? (
              <p className="error-text">{status.lastError}</p>
            ) : null}
            {message ? <p className="success-text">{message}</p> : null}
            {error ? <p className="error-text">{error}</p> : null}

            {testResult ? (
              <div className={`test-result ${testResult.ok ? "ok" : "fail"}`}>
                <strong>
                  {testResult.ok ? "Last test passed" : "Last test failed"}
                </strong>
                <span>
                  {testResult.ok
                    ? `${testResult.connectionType?.toUpperCase()} · ${testResult.durationMs} ms`
                    : (testResult.error ?? "Unknown error")}
                </span>
                {testResult.ok && testResult.deviceInfo ? (
                  <dl className="device-info-inline">
                    <div>
                      <dt>userCounts</dt>
                      <dd>{testResult.deviceInfo.userCounts}</dd>
                    </div>
                    <div>
                      <dt>logCounts</dt>
                      <dd>{testResult.deviceInfo.logCounts}</dd>
                    </div>
                    <div>
                      <dt>logCapacity</dt>
                      <dd>{testResult.deviceInfo.logCapacity}</dd>
                    </div>
                  </dl>
                ) : null}
              </div>
            ) : null}

            {webhookTest ? (
              <div className={`test-result ${webhookTest.ok ? "ok" : "fail"}`} role="status">
                <strong>{webhookTest.ok ? "Webhook test passed" : "Webhook test failed"}</strong>
                <span>{webhookTest.message}</span>
                <span className="test-result-meta">
                  {webhookTest.url}
                  {webhookTest.status ? ` · answered in ${webhookTest.durationMs} ms` : ""}
                </span>
              </div>
            ) : null}

            {status.sync.inProgress ? (
              <div className="sync-progress">
                <strong>
                  {status.sync.phase === "downloading"
                    ? "Downloading attendance from device…"
                    : "Sending attendance to webhook…"}
                </strong>
                <span>
                  {status.sync.processed}
                  {status.sync.total > 0 ? ` / ${status.sync.total}` : ""}
                  {status.sync.phase === "uploading"
                    ? ` · sent ${status.sync.sent}, failed ${status.sync.failed}`
                    : ""}
                </span>
              </div>
            ) : null}

            {syncResult ? (
              <div className={`test-result ${syncResult.ok ? "ok" : "fail"}`}>
                <strong>
                  {syncResult.ok
                    ? "Sync completed"
                    : "Sync completed with errors"}
                </strong>
                <span>
                  {syncResult.sent} sent, {syncResult.failed} failed of{" "}
                  {syncResult.total} · {syncResult.durationMs} ms
                </span>
              </div>
            ) : null}

            <div className="button-row">
              {status.connected ? (
                <>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy !== null}
                    onClick={() =>
                      runAction("refresh", async () => {
                        const next = await refreshInfo();
                        setStatus(next);
                        setMessage("Device info refreshed.");
                      })
                    }
                  >
                    <ActionLabel icon={RefreshCw} label="Refresh info" loadingLabel="Refreshing…" loading={busy === "refresh"} />
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy !== null || !status.webhook.enabled || status.sync.inProgress}
                    onClick={() =>
                      runAction("sync", async () => {
                        setSyncResult(null);
                        const result = await syncAttendances();
                        setSyncResult(result);
                        const next = await refreshStatus();
                        setStatus(next);
                        if (result.ok) {
                          setMessage(
                            `Synced ${result.sent} attendance records to webhook.`,
                          );
                        } else {
                          setError(
                            `Synced with errors: ${result.sent} sent, ${result.failed} failed.`,
                          );
                        }
                      })
                    }
                  >
                    <ActionLabel icon={UploadCloud} label="Sync attendance" loadingLabel="Syncing…" loading={busy === "sync" || status.sync.inProgress} />
                  </button>
                  <button
                    type="button"
                    className="danger"
                    disabled={busy !== null}
                    onClick={() =>
                      confirm({
                        title: "Reset device",
                        description:
                          "This permanently deletes all users, fingerprints, attendance logs, and other data on the ZKT device. This cannot be undone.",
                        confirmText: "Reset device",
                        variant: "destructive",
                        onConfirm: () =>
                          runAction("reset", async () => {
                            const next = await resetDevice();
                            setStatus(next);
                            setMessage("Device has been fully reset.");
                          }),
                      })
                    }
                  >
                    <ActionLabel icon={RotateCcw} label="Reset device" loadingLabel="Resetting…" loading={busy === "reset"} />
                  </button>
                  <button
                    type="button"
                    className="danger"
                    disabled={busy !== null}
                    onClick={() =>
                      runAction("disconnect", async () => {
                        const next = await disconnect();
                        setStatus(next);
                        setMessage("Disconnected from device.");
                      })
                    }
                  >
                    <ActionLabel icon={Unplug} label="Disconnect" loadingLabel="Disconnecting…" loading={busy === "disconnect"} />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="primary"
                  disabled={busy !== null || !config.ip.trim()}
                  onClick={() =>
                    runAction("connect", async () => {
                      const next = await connect(config);
                      setStatus(next);
                      if (next.deviceInfo) {
                        const { userCounts, logCounts, logCapacity } =
                          next.deviceInfo;
                        setMessage(
                          `Connected — userCounts: ${userCounts}, logCounts: ${logCounts}, logCapacity: ${logCapacity}`,
                        );
                      } else {
                        setMessage("Connected to device.");
                      }
                    })
                  }
                >
                  <ActionLabel icon={Plug} label="Connect" loadingLabel="Connecting…" loading={busy === "connect"} />
                </button>
              )}
            </div>
          </section>
        </main>
      ) : activeTab === "users" ? (
        <UsersPage connected={status.connected} />
      ) : activeTab === "settings" ? (
        <SettingsPage />
      ) : (
        <AttendanceLogPage connected={status.connected} />
      )}
    </div>
  );
}
