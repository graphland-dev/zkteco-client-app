import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import {
  getStartupSettings,
  saveStartupSettings,
  type StartupSettings,
} from "@/startup-settings";
import { DEMO_MODE_ENABLED } from "@/demo/config";
import {
  clearDemoData,
  ensureDemoSeed,
  loadAttendanceLog,
  simulateAttendancePunch,
} from "@/demo/seed";
import { Button } from "@/components/ui/button";
import { isTauriRuntime } from "@/tauri-runtime";
import {
  CONFIG_UNLOCK_MS,
  formatCountdown,
  lockConfig,
  unlockConfig,
  useConfigLock,
} from "@/hooks/use-config-lock";
import { Loader2, Lock, LockOpen, RefreshCw, Save, Trash2 } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { clearSystemLog, getAutoSync, getSystemLog, saveAutoSync } from "@/api";
import { useConfirmation } from "@/hooks/use-confirm";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { SystemLogEntry, SystemLogLevel } from "@/types";

const LEVEL_LABEL: Record<SystemLogLevel, string> = {
  info: "Info",
  warn: "Warning",
  error: "Error",
};

function AutoSyncPanel() {
  const queryClient = useQueryClient();
  const statusQuery = useQuery({
    queryKey: ["auto-sync"],
    queryFn: getAutoSync,
    refetchInterval: 15000,
    retry: false,
  });
  const [enabled, setEnabled] = useState(true);
  const [minutes, setMinutes] = useState("10");
  const [loadedOnce, setLoadedOnce] = useState(false);

  // Fill the form from the saved setting once; later refreshes only update the times.
  useEffect(() => {
    if (loadedOnce || !statusQuery.data) return;
    setEnabled(statusQuery.data.enabled);
    setMinutes(String(statusQuery.data.intervalMinutes));
    setLoadedOnce(true);
  }, [statusQuery.data, loadedOnce]);

  const saveMutation = useMutation({
    mutationFn: saveAutoSync,
    onSuccess: (status) => {
      queryClient.setQueryData(["auto-sync"], status);
      setEnabled(status.enabled);
      setMinutes(String(status.intervalMinutes));
    },
  });

  const saved = statusQuery.data;
  const parsed = Number(minutes);
  const valid = Number.isInteger(parsed) && parsed >= 1 && parsed <= 1440;
  const dirty = saved ? saved.enabled !== enabled || saved.intervalMinutes !== parsed : false;
  const time = (iso: string | null) =>
    iso ? new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "—";

  return (
    <section className="panel">
      <div className="panel-header">
        <h2>Auto sync</h2>
        <p>Send punches stored on the device to HMS on a schedule, without pressing Sync.</p>
      </div>

      <div className="settings-list">
        <label className="settings-toggle">
          <div>
            <span className="settings-toggle-label">Sync automatically</span>
            <p className="field-hint">
              Also syncs once whenever the device connects or reconnects. When off, live punches
              are still sent as they happen, but stored punches wait for the Sync button.
            </p>
          </div>
          <input
            type="checkbox"
            checked={enabled}
            disabled={!saved || saveMutation.isPending}
            onChange={(event) => setEnabled(event.target.checked)}
          />
        </label>

        <label className={`settings-toggle ${enabled ? "" : "disabled"}`}>
          <div>
            <span className="settings-toggle-label">Sync every</span>
            <p className="field-hint">Between 1 and 1440 minutes (24 hours).</p>
          </div>
          <span className="interval-input">
            <input
              type="number"
              min={1}
              max={1440}
              step={1}
              inputMode="numeric"
              aria-label="Minutes between automatic syncs"
              aria-invalid={!valid}
              value={minutes}
              disabled={!enabled || !saved || saveMutation.isPending}
              onChange={(event) => setMinutes(event.target.value)}
            />
            minutes
          </span>
        </label>
      </div>

      {saved ? (
        <p className="field-hint">
          {saved.enabled
            ? `Last automatic sync: ${time(saved.lastRunAt)} · Next: ${time(saved.nextRunAt)}`
            : "Auto sync is off."}
        </p>
      ) : null}

      <div className="button-row">
        <Button
          type="button"
          disabled={!dirty || (enabled && !valid) || saveMutation.isPending}
          onClick={() =>
            saveMutation.mutate({
              enabled,
              intervalMinutes: valid ? parsed : (saved?.intervalMinutes ?? 10),
            })
          }
        >
          {saveMutation.isPending ? (
            <Loader2 className="mr-1 h-4 w-4 animate-spin" />
          ) : (
            <Save className="mr-1 h-4 w-4" />
          )}
          {saveMutation.isPending ? "Saving…" : "Save"}
        </Button>
      </div>

      {enabled && !valid ? (
        <p className="error-text" role="alert">Enter a whole number of minutes from 1 to 1440.</p>
      ) : null}
      {statusQuery.error ? (
        <p className="error-text" role="alert">
          Could not load the auto sync setting: {(statusQuery.error as Error).message}
        </p>
      ) : null}
      {saveMutation.error ? (
        <p className="error-text" role="alert">
          Could not save: {(saveMutation.error as Error).message}
        </p>
      ) : null}
      {saveMutation.isSuccess && !dirty ? <p className="success-text">Saved.</p> : null}
    </section>
  );
}

type LevelFilter = "all" | "problems";

function SystemLogPanel() {
  const queryClient = useQueryClient();
  const { trigger: confirm } = useConfirmation();
  const [filter, setFilter] = useState<LevelFilter>("all");

  const logQuery = useQuery({
    queryKey: ["system-log"],
    queryFn: getSystemLog,
    refetchInterval: 3000,
    // Show a failure straight away instead of retrying silently.
    retry: false,
  });
  const clearMutation = useMutation({
    mutationFn: clearSystemLog,
    onSuccess: (entries) => queryClient.setQueryData(["system-log"], entries),
  });

  const entries: SystemLogEntry[] = logQuery.data ?? [];
  const shown = filter === "all" ? entries : entries.filter((entry) => entry.level !== "info");
  const problemCount = entries.filter((entry) => entry.level !== "info").length;

  return (
    <section className="panel system-log-panel">
      <div className="panel-header">
        <h2>System log</h2>
        <p>
          Connections, disconnections, reconnect attempts, sync results and errors. Saved on this
          computer.
        </p>
      </div>

      <div className="system-log-toolbar">
        <div className="system-log-filter" role="group" aria-label="Filter log">
          <button
            type="button"
            className={filter === "all" ? "active" : ""}
            aria-pressed={filter === "all"}
            onClick={() => setFilter("all")}
          >
            All ({entries.length})
          </button>
          <button
            type="button"
            className={filter === "problems" ? "active" : ""}
            aria-pressed={filter === "problems"}
            onClick={() => setFilter("problems")}
          >
            Errors only ({problemCount})
          </button>
        </div>
        <div className="button-row">
          <Button
            type="button"
            variant="outline"
            disabled={logQuery.isFetching}
            onClick={() => logQuery.refetch()}
          >
            {logQuery.isFetching ? (
              <Loader2 className="mr-1 h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="mr-1 h-4 w-4" />
            )}
            Refresh
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={entries.length === 0 || clearMutation.isPending}
            onClick={() =>
              confirm({
                title: "Clear system log",
                description: "This deletes the saved log on this computer. It cannot be undone.",
                confirmText: "Clear log",
                variant: "destructive",
                onConfirm: () => clearMutation.mutate(),
              })
            }
          >
            {clearMutation.isPending ? (
              <Loader2 className="mr-1 h-4 w-4 animate-spin" />
            ) : (
              <Trash2 className="mr-1 h-4 w-4" />
            )}
            Clear log
          </Button>
        </div>
      </div>

      {logQuery.error ? (
        <p className="error-text" role="alert">
          Could not load the system log: {(logQuery.error as Error).message}. Quit the app from the
          tray and open it again.
        </p>
      ) : null}

      {logQuery.error && entries.length === 0 ? null : shown.length === 0 ? (
        <p className="field-hint">
          {logQuery.isLoading
            ? "Loading…"
            : filter === "problems"
              ? "No errors recorded."
              : "Nothing recorded yet."}
        </p>
      ) : (
        <ul className="system-log-list">
          {shown.map((entry) => (
            <li key={entry.id} className={entry.level}>
              <span className="system-log-level">{LEVEL_LABEL[entry.level]}</span>
              <span className="system-log-message">{entry.message}</span>
              <time dateTime={entry.at}>{new Date(entry.at).toLocaleString()}</time>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** A fresh 4-digit PIN, made in the app only; it is never stored or sent anywhere. */
function randomPin(): string {
  const value = crypto.getRandomValues(new Uint16Array(1))[0]! % 10000;
  return String(value).padStart(4, "0");
}

function UnlockPinDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [pin, setPin] = useState("");
  const [typed, setTyped] = useState("");
  const [wrong, setWrong] = useState(false);

  // A new PIN every time the dialog opens.
  useEffect(() => {
    if (!open) return;
    setPin(randomPin());
    setTyped("");
    setWrong(false);
  }, [open]);

  const submit = (value: string) => {
    if (value === pin) {
      unlockConfig();
      onOpenChange(false);
    } else {
      setWrong(true);
      setTyped("");
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-4 p-5 sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Unlock device configuration</DialogTitle>
          <DialogDescription>Type this PIN to unlock the settings.</DialogDescription>
        </DialogHeader>

        <form
          className="pin-form"
          onSubmit={(event) => {
            event.preventDefault();
            submit(typed);
          }}
        >
          <p className="pin-display" aria-label={`PIN ${pin.split("").join(" ")}`}>
            {pin}
          </p>
          <input
            className="pin-input"
            aria-label="Type the PIN"
            aria-invalid={wrong}
            inputMode="numeric"
            autoComplete="off"
            autoFocus
            maxLength={4}
            placeholder="••••"
            value={typed}
            onChange={(event) => {
              const value = event.target.value.replace(/\D/g, "").slice(0, 4);
              setTyped(value);
              setWrong(false);
              if (value.length === 4 && value === pin) submit(value);
            }}
          />
          <p className={wrong ? "error-text" : "field-hint"} role={wrong ? "alert" : undefined}>
            {wrong
              ? "That PIN doesn't match. Try again."
              : "The configuration locks again after 2 minutes."}
          </p>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={typed.length !== 4}>
              <LockOpen className="mr-1 h-4 w-4" />
              Unlock
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ConfigLockPanel() {
  const { locked, secondsLeft } = useConfigLock();
  const [pinOpen, setPinOpen] = useState(false);
  const minutes = CONFIG_UNLOCK_MS / 60000;
  return (
    <section className="panel">
      <div className="panel-header">
        <h2>Device configuration lock</h2>
        <p>
          The device IP, ports and webhook on the Device tab are locked so they can't be changed
          by accident.
        </p>
      </div>

      <p className={`lock-note ${locked ? "locked" : "unlocked"}`}>
        {locked ? (
          <Lock className="btn-icon" aria-hidden />
        ) : (
          <LockOpen className="btn-icon" aria-hidden />
        )}
        <span>
          {locked
            ? "Locked."
            : `Unlocked. Locks again in ${formatCountdown(secondsLeft)}.`}
        </span>
      </p>

      <div className="button-row">
        {locked ? (
          <Button type="button" onClick={() => setPinOpen(true)}>
            <LockOpen className="mr-1 h-4 w-4" />
            Unlock for {minutes} minutes
          </Button>
        ) : (
          <Button type="button" variant="outline" onClick={lockConfig}>
            <Lock className="mr-1 h-4 w-4" />
            Lock now
          </Button>
        )}
      </div>

      <UnlockPinDialog open={pinOpen} onOpenChange={setPinOpen} />
    </section>
  );
}

const DEFAULT_STARTUP_SETTINGS: StartupSettings = {
  launchOnStartup: true,
  startInTray: true,
};

type SaveState = "idle" | "saving" | "saved" | "error";

function notifyAttendanceUpdated() {
  window.dispatchEvent(new Event("gl-zkt-attendance-updated"));
}

export function SettingsPage() {
  const [settings, setSettings] = useState<StartupSettings>(DEFAULT_STARTUP_SETTINGS);
  const [ready, setReady] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [demoMessage, setDemoMessage] = useState<string | null>(null);
  const [passCount, setPassCount] = useState(0);
  const [appVersion, setAppVersion] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    getStartupSettings()
      .then((loaded) => {
        if (!cancelled) {
          setSettings(loaded);
          setReady(true);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setReady(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    getVersion()
      .then((version) => {
        if (!cancelled) setAppVersion(version);
      })
      .catch(() => {
        if (!cancelled) setAppVersion(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Seed demo data into localStorage only when Settings is opened (and demo mode is on).
  useEffect(() => {
    if (!ready || !DEMO_MODE_ENABLED) return;
    const wrote = ensureDemoSeed();
    setPassCount(loadAttendanceLog().length);
    if (wrote) {
      setDemoMessage("Demo seed written to localStorage (users + previous punches from all machines).");
      notifyAttendanceUpdated();
    }
  }, [ready]);

  async function updateSetting<K extends keyof StartupSettings>(
    key: K,
    value: StartupSettings[K],
  ) {
    const next = { ...settings, [key]: value };
    setSettings(next);
    setSaveState("saving");
    setError(null);

    try {
      const saved = await saveStartupSettings(next);
      setSettings(saved);
      setSaveState("saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaveState("error");
    }
  }

  function handleSimulate() {
    ensureDemoSeed();
    const pass = simulateAttendancePunch();
    setPassCount(loadAttendanceLog().length);
    setDemoMessage(
      `Simulated punch: ${pass.userName ?? pass.userId} @ ${pass.deviceIp} (${new Date(pass.attTime).toLocaleTimeString()})`,
    );
    notifyAttendanceUpdated();
  }

  function handleClearDemo() {
    clearDemoData();
    setPassCount(0);
    setDemoMessage("Demo seed and attendance log cleared from localStorage.");
    notifyAttendanceUpdated();
  }

  if (!ready) {
    return (
      <section className="panel">
        <div className="panel-header">
          <h2>Startup settings</h2>
          <p>Loading preferences…</p>
        </div>
      </section>
    );
  }

  return (
    <main className="layout settings-layout">
      <section className="panel">
        <div className="panel-header">
          <h2>Startup settings</h2>
          <p>Control how the app behaves when your computer starts.</p>
        </div>

        <div className="settings-list">
          <label className="settings-toggle">
            <div>
              <span className="settings-toggle-label">Launch at login</span>
              <p className="field-hint">
                Start Graphland ZKT Client automatically when you sign in to your computer.
              </p>
            </div>
            <input
              type="checkbox"
              checked={settings.launchOnStartup}
              disabled={saveState === "saving"}
              onChange={(event) => updateSetting("launchOnStartup", event.target.checked)}
            />
          </label>

          <label className={`settings-toggle ${!settings.launchOnStartup ? "disabled" : ""}`}>
            <div>
              <span className="settings-toggle-label">Start in system tray</span>
              <p className="field-hint">
                When launched at login, keep the window hidden and run from the tray icon. Click
                the tray icon to open the window.
              </p>
            </div>
            <input
              type="checkbox"
              checked={settings.startInTray}
              disabled={saveState === "saving" || !settings.launchOnStartup}
              onChange={(event) => updateSetting("startInTray", event.target.checked)}
            />
          </label>
        </div>

        <p className="field-hint">
          Closing the window keeps the app running in the tray. Choose <strong>Quit</strong> from
          the tray menu to fully exit. The app also auto-connects to the saved device IP on startup.
        </p>

        {saveState === "saved" ? <p className="success-text">Startup settings saved.</p> : null}
        {error ? <p className="error-text">{error}</p> : null}
      </section>

      <AutoSyncPanel />

      <ConfigLockPanel />

      <SystemLogPanel />

      {DEMO_MODE_ENABLED ? (
        <section className="panel">
          <div className="panel-header">
            <h2>Demo / seed data</h2>
            <p>
              Seed data is written to localStorage when you open Settings. Turn off via{" "}
              <code>DEMO_MODE_ENABLED</code> in <code>src/demo/config.ts</code>.
            </p>
          </div>

          <p className="field-hint">
            Stored punches: <strong>{passCount}</strong>
          </p>

          <div className="button-row">
            <Button type="button" onClick={handleSimulate}>
              Simulate attendance
            </Button>
            <Button type="button" variant="outline" onClick={handleClearDemo}>
              Clear demo data
            </Button>
          </div>

          {demoMessage ? <p className="success-text">{demoMessage}</p> : null}
        </section>
      ) : null}

      {appVersion ? (
        <p className="settings-version" aria-label="App version">
          Version {appVersion}
        </p>
      ) : null}
    </main>
  );
}
