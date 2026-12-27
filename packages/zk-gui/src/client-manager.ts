import { ZKTecoClient, ZkConnectionError, ZkError, summarizeFingerprintTemplates } from "@graphland/zkteco";
import type { AttendanceRecord, CreateUserInput, RealTimeLog, UpdateUserInput } from "@graphland/zkteco";
import type {
  AutoSyncSettings,
  AutoSyncStatus,
  ClientConfig,
  ConnectionStatus,
  PunchRecord,
  TestConnectionResult,
  SyncAttendanceResult,
  SyncProgress,
  UserWriteInput,
  WebhookAttendanceItem,
  WebhookPassRecord,
  WebhookStatus,
} from "./types.ts";
import {
  parseUsersCsv,
  toCreateUserInput,
  toUpdateUserInput,
  type ImportUsersOptions,
  type ImportUsersResult,
} from "./user-csv.ts";
import { logEvent } from "./system-log.ts";
import { deviceUsersUrlFor, fetchHmsDeviceUsers, postClientEvent, postDeviceCredentials } from "./webhook.ts";
import { isValidWebhookUrl, normalizeWebhookSecret, normalizeWebhookUrl, sendWebhookBatch, sendWebhookInBatches, toAttendanceWebhookItem, toPassWebhookItem } from "./webhook.ts";

const MAX_RECENT_PASSES = 50;
/** How often an idle connection is probed. */
const HEARTBEAT_INTERVAL_MS = 15000;
/** Probe failures in a row (on a still-open socket) before reconnecting. */
const HEARTBEAT_MAX_FAILURES = 2;
const HEARTBEAT_RETRY_MS = 3000;
/** First redelivery attempt for a live punch HMS did not accept. */
const PENDING_RETRY_MS = 5000;
/** Wait before each reconnect attempt; the last value repeats forever. */
const RECONNECT_DELAYS_MS = [2000, 5000, 10000, 20000, 30000];
/** Live punches kept for redelivery while the webhook is unreachable. */
const MAX_PENDING_PASSES = 1000;
/** Overlap applied to the catch-up sync window. */
const CATCH_UP_OVERLAP_MS = 60000;

function serializePunchRecord(record: AttendanceRecord): PunchRecord {
  return {
    userSn: record.userSn,
    deviceUserId: record.deviceUserId,
    recordTime: record.recordTime.toISOString(),
    punch: record.punch,
    // Check-in/out is decided by the backend; this app only shows punches.
    punchLabel: record.punch !== undefined ? "punched" : record.punchLabel,
    status: record.status,
    statusLabel: record.statusLabel,
  };
}

function formatError(err: unknown): string {
  if (err instanceof ZkConnectionError) return err.message;
  if (err instanceof ZkError) return err.toast();
  if (err instanceof Error) return err.message;
  return String(err);
}

function toClientOptions(config: ClientConfig) {
  return {
    ip: config.ip.trim(),
    port: config.port ?? 4370,
    timeout: config.timeout ?? 10000,
    udpPort: config.udpPort ?? 4000,
    commKey: config.commKey ?? 0,
    openDoorDelaySec: config.openDoorDelaySec ?? 3,
  };
}

export class ClientManager {
  private client: ZKTecoClient | null = null;
  private activeConfig: ClientConfig | null = null;
  private deviceInfo: ConnectionStatus["deviceInfo"] = null;
  private lastError: string | null = null;
  private connecting = false;
  private webhookUrl: string | null = null;
  private webhookSecret: string | null = null;
  private webhookListening = false;
  private webhookPassesForwarded = 0;
  private webhookLastPassAt: string | null = null;
  private webhookLastDeliveredAt: string | null = null;
  private webhookLastError: string | null = null;
  private recentPasses: WebhookPassRecord[] = [];
  /** Config we should stay connected to; null after a manual disconnect. */
  private desiredConfig: ClientConfig | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private reconnectInFlight = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatBusy = false;
  private heartbeatFailures = 0;
  private heartbeatTicks = 0;
  /** Last fingerprint/card status sent to HMS, to skip unchanged resends. */
  private lastCredentialsSent: string | null = null;
  private credentialsSyncSupported = true;
  private lastDisconnectedAt: string | null = null;
  private pendingPasses: WebhookAttendanceItem[] = [];
  /** Newest device record time delivered by a fully successful sync. */
  private lastSyncedRecordMs: number | null = null;
  /** How many records the device held at the last fully successful sync. */
  private lastSyncedCount: number | null = null;
  private autoSyncSettings: AutoSyncSettings = { enabled: true, intervalMinutes: 10 };
  private autoSyncTimer: ReturnType<typeof setInterval> | null = null;
  private autoSyncLastRunAt: string | null = null;
  private autoSyncNextRunAt: string | null = null;
  private sync: SyncProgress = {
    inProgress: false,
    phase: "idle",
    total: 0,
    processed: 0,
    sent: 0,
    failed: 0,
    lastError: null,
  };

  private getSyncProgress(): SyncProgress {
    return { ...this.sync };
  }

  private getWebhookStatus(): WebhookStatus {
    return {
      enabled: Boolean(this.webhookUrl),
      url: this.webhookUrl,
      listening: this.webhookListening,
      passesForwarded: this.webhookPassesForwarded,
      lastPassAt: this.webhookLastPassAt,
      lastDeliveredAt: this.webhookLastDeliveredAt,
      lastError: this.webhookLastError,
      recentPasses: [...this.recentPasses],
      pendingPasses: this.pendingPasses.length,
    };
  }

  getStatus(): ConnectionStatus {
    return {
      connected: this.client?.isConnected ?? false,
      connecting: this.connecting,
      reconnecting:
        this.desiredConfig !== null &&
        !(this.client?.isConnected ?? false) &&
        (this.reconnectTimer !== null || this.reconnectInFlight),
      reconnectAttempt: this.reconnectAttempt,
      lastDisconnectedAt: this.lastDisconnectedAt,
      connectionType: this.client?.connectionType ?? null,
      deviceInfo: this.deviceInfo,
      lastError: this.lastError,
      config: this.activeConfig,
      webhook: this.getWebhookStatus(),
      sync: this.getSyncProgress(),
    };
  }

  private resetWebhookState(url: string | null = null): void {
    this.webhookUrl = url;
    this.webhookSecret = null;
    this.webhookListening = false;
    this.webhookPassesForwarded = 0;
    this.webhookLastPassAt = null;
    this.webhookLastDeliveredAt = null;
    this.webhookLastError = null;
    this.recentPasses = [];
    this.pendingPasses = [];
    this.lastSyncedRecordMs = null;
    this.lastSyncedCount = null;
  }

  private setWebhookFromConfig(config: ClientConfig): void {
    const url = normalizeWebhookUrl(config.webhookUrl);
    if (url && !isValidWebhookUrl(url)) {
      throw new Error("Webhook URL must be a valid http:// or https:// URL");
    }
    this.webhookUrl = url || null;
    const secret = normalizeWebhookSecret(config.webhookSecret);
    this.webhookSecret = secret || null;
  }

  /** Reports the device link to the HMS Punch Log without holding anything up. */
  private notifyHms(event: "connected" | "disconnected", deviceIp: string, message?: string): void {
    if (!this.webhookUrl) return;
    void postClientEvent(
      this.webhookUrl,
      { event, deviceIp: deviceIp.trim(), message },
      this.webhookSecret ?? undefined,
    );
  }

  private async startWebhookListener(): Promise<void> {
    if (!this.client?.isConnected || !this.webhookUrl) {
      this.webhookListening = false;
      return;
    }

    try {
      await this.client.getRealTimeLogs((log) => {
        void this.handlePass(log);
      });
      this.webhookListening = true;
      this.webhookLastError = null;
    } catch (err) {
      this.webhookListening = false;
      this.webhookLastError = formatError(err);
      logEvent("error", `Could not start listening for live punches: ${this.webhookLastError}`);
    }
  }

  private pushRecentPass(record: WebhookPassRecord): void {
    this.recentPasses = [record, ...this.recentPasses].slice(0, MAX_RECENT_PASSES);
  }

  clearWebhookLog(): ConnectionStatus {
    this.webhookPassesForwarded = 0;
    this.webhookLastPassAt = null;
    this.webhookLastDeliveredAt = null;
    this.webhookLastError = null;
    this.recentPasses = [];
    return this.getStatus();
  }

  private async handlePass(log: RealTimeLog): Promise<void> {
    const url = this.webhookUrl;
    const deviceIp = this.activeConfig?.ip;
    if (!url || !deviceIp) return;

    const attTime = log.attTime.toISOString();
    const passAt = new Date().toISOString();
    this.webhookLastPassAt = passAt;

    const item = toPassWebhookItem(log, deviceIp);

    try {
      await sendWebhookBatch(url, [item], { secret: this.webhookSecret ?? undefined });
      this.webhookLastDeliveredAt = new Date().toISOString();
      this.webhookLastError = null;
      this.webhookPassesForwarded += 1;
      this.pushRecentPass({
        userId: log.userId,
        attTime,
        delivered: true,
        deliveredAt: this.webhookLastDeliveredAt,
        deviceIp,
        punch: item.punch,
      });
    } catch (err) {
      const message = formatError(err);
      this.webhookLastError = message;
      logEvent(
        "warn",
        `Could not send the punch from employee ${log.userId} to HMS: ${message}. It will be retried.`,
      );
      // Keep it for redelivery: once shortly, then on every heartbeat.
      this.pendingPasses.push(item);
      setTimeout(() => void this.flushPendingPasses().catch(() => undefined), PENDING_RETRY_MS);
      if (this.pendingPasses.length > MAX_PENDING_PASSES) {
        this.pendingPasses = this.pendingPasses.slice(-MAX_PENDING_PASSES);
      }
      this.pushRecentPass({
        userId: log.userId,
        attTime,
        delivered: false,
        error: message,
        deviceIp,
        punch: item.punch,
      });
    }
  }

  /** Redelivers live punches the webhook did not accept earlier. */
  private async flushPendingPasses(): Promise<void> {
    const url = this.webhookUrl;
    if (!url || this.pendingPasses.length === 0) return;

    const items = this.pendingPasses;
    this.pendingPasses = [];
    const { sent, error } = await sendWebhookInBatches(url, items, {
      secret: this.webhookSecret ?? undefined,
    });

    if (sent > 0) {
      const deliveredAt = new Date().toISOString();
      const delivered = new Set(
        items.slice(0, sent).map((item) => `${item.userId}|${item.recordTime}`),
      );
      this.recentPasses = this.recentPasses.map((pass) =>
        !pass.delivered && delivered.has(`${pass.userId}|${pass.attTime}`)
          ? { userId: pass.userId, attTime: pass.attTime, deviceIp: pass.deviceIp, punch: pass.punch, delivered: true, deliveredAt }
          : pass,
      );
      this.webhookPassesForwarded += sent;
      this.webhookLastDeliveredAt = deliveredAt;
      logEvent("info", `Delivered ${sent} waiting punch${sent === 1 ? "" : "es"} to HMS.`);
    }
    if (error) {
      this.pendingPasses = [...items.slice(sent), ...this.pendingPasses];
      this.webhookLastError = formatError(error);
    } else {
      this.webhookLastError = null;
    }
  }

  // --- connection supervision ---------------------------------------------

  /** Opens a session and starts live forwarding + heartbeat. Throws on failure. */
  private async openClient(config: ClientConfig): Promise<void> {
    const client = new ZKTecoClient(toClientOptions(config));
    try {
      await client.connect({
        onError: (error) => {
          this.lastError = error.message;
        },
        onClose: () => {
          if (this.client === client) {
            this.handleConnectionLost(client, "The device closed the connection");
          }
        },
      });
      this.client = client;
      this.activeConfig = config;
      this.deviceInfo = await client.getInfo();
    } catch (err) {
      if (this.client === client) this.client = null;
      await client.disconnect().catch(() => undefined);
      throw err;
    }
    this.heartbeatFailures = 0;
    this.lastCredentialsSent = null;
    this.credentialsSyncSupported = true;
    await this.startWebhookListener();
    this.startHeartbeat();
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      void this.heartbeat();
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  /**
   * Probes the device so a dead link is noticed within seconds instead of at
   * the next sync, and keeps idle connections from being expired.
   */
  private async heartbeat(): Promise<void> {
    const client = this.client;
    if (!client || this.heartbeatBusy || this.sync.inProgress) return;

    this.heartbeatBusy = true;
    try {
      try {
        this.deviceInfo = await client.getInfo();
        this.heartbeatFailures = 0;
      } catch (err) {
        if (this.client !== client) return;
        this.heartbeatFailures += 1;
        if (!client.isConnected || this.heartbeatFailures >= HEARTBEAT_MAX_FAILURES) {
          this.handleConnectionLost(
            client,
            `Lost connection to the device: ${formatError(err)}`,
          );
        } else {
          logEvent(
            "warn",
            `The device did not answer a check (${this.heartbeatFailures} of ${HEARTBEAT_MAX_FAILURES}): ${formatError(err)}`,
          );
          // Confirm quickly instead of waiting a whole interval.
          setTimeout(() => void this.heartbeat(), HEARTBEAT_RETRY_MS);
        }
        return;
      }

      if (this.webhookUrl && !this.webhookListening) {
        await this.startWebhookListener();
      }
      await this.flushPendingPasses().catch(() => undefined);
      // Every ~2 minutes, pick up fingers enrolled or removed on the device;
      // every ~10 minutes resend regardless, so HMS is corrected if it drifted.
      this.heartbeatTicks += 1;
      if (this.heartbeatTicks % 8 === 0) {
        await this.syncCredentialsToHms({ force: this.heartbeatTicks % 40 === 0 });
      }
    } finally {
      this.heartbeatBusy = false;
    }
  }

  private handleConnectionLost(client: ZKTecoClient, reason: string): void {
    if (this.client !== client) return;
    this.client = null;
    this.deviceInfo = null;
    this.webhookListening = false;
    this.stopHeartbeat();
    this.lastError = reason;
    this.lastDisconnectedAt = new Date().toISOString();
    console.error(`ZK_CONNECTION_LOST=${reason}`);
    logEvent(
      "error",
      `Disconnected from the device: ${reason}.${this.desiredConfig ? " Reconnecting automatically." : ""}`,
    );
    if (this.activeConfig) this.notifyHms("disconnected", this.activeConfig.ip, reason);
    void client.disconnect().catch(() => undefined);
    if (this.desiredConfig) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || !this.desiredConfig) return;
    const delay =
      RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)]!;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnectNow();
    }, delay);
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
  }

  private async reconnectNow(): Promise<void> {
    const config = this.desiredConfig;
    if (!config || this.client?.isConnected || this.reconnectInFlight) return;

    this.reconnectInFlight = true;
    this.reconnectAttempt += 1;
    try {
      await this.openClient(config);
    } catch (err) {
      this.lastError = formatError(err);
      this.reconnectInFlight = false;
      // The retry never stops, so only the first few and every tenth are logged.
      if (this.reconnectAttempt <= 5 || this.reconnectAttempt % 10 === 0) {
        logEvent("warn", `Reconnect attempt ${this.reconnectAttempt} failed: ${this.lastError}`);
      }
      // A manual disconnect/connect may have happened while we were trying.
      if (this.desiredConfig === config) this.scheduleReconnect();
      return;
    }
    this.reconnectInFlight = false;

    if (this.desiredConfig !== config) return;
    console.log(`ZK_RECONNECTED=${config.ip} attempts=${this.reconnectAttempt}`);
    logEvent(
      "info",
      `Reconnected to the device at ${config.ip} after ${this.reconnectAttempt} attempt${this.reconnectAttempt === 1 ? "" : "s"}.`,
    );
    this.reconnectAttempt = 0;
    this.lastError = null;
    this.notifyHms("connected", config.ip, "Reconnected to the device.");

    // Pick up punches made while the link was down.
    await this.autoSync("reconnect");
  }

  /**
   * One sync after a link comes up (manual connect, startup, auto-reconnect, or
   * a webhook URL being set), so punches stored on the device reach the webhook
   * without anyone pressing Sync.
   */
  private async autoSync(reason: string): Promise<void> {
    if (!this.autoSyncSettings.enabled) return;
    if (!this.webhookUrl || !this.client?.isConnected || this.sync.inProgress) return;
    try {
      const result = await this.syncAttendances({ incremental: true });
      this.autoSyncLastRunAt = new Date().toISOString();
      console.log(
        `ZK_AUTO_SYNC=${reason} total=${result.total} sent=${result.sent} failed=${result.failed}`,
      );
    } catch (err) {
      console.error(`ZK_AUTO_SYNC_FAILED=${reason} ${formatError(err)}`);
      logEvent("error", `Automatic sync failed: ${formatError(err)}`);
    }
  }

  /** Applies the Auto sync switch and interval from Settings. */
  setAutoSyncSettings(settings: AutoSyncSettings, options: { log?: boolean } = {}): AutoSyncStatus {
    const changed =
      settings.enabled !== this.autoSyncSettings.enabled ||
      settings.intervalMinutes !== this.autoSyncSettings.intervalMinutes;
    this.autoSyncSettings = { ...settings };

    if (this.autoSyncTimer) clearInterval(this.autoSyncTimer);
    this.autoSyncTimer = null;
    this.autoSyncNextRunAt = null;

    if (settings.enabled) {
      const everyMs = settings.intervalMinutes * 60_000;
      this.autoSyncNextRunAt = new Date(Date.now() + everyMs).toISOString();
      this.autoSyncTimer = setInterval(() => {
        this.autoSyncNextRunAt = new Date(Date.now() + everyMs).toISOString();
        void this.autoSync("scheduled");
      }, everyMs);
    }

    if (options.log && changed) {
      logEvent(
        "info",
        settings.enabled
          ? `Auto sync is on: every ${settings.intervalMinutes} minute${settings.intervalMinutes === 1 ? "" : "s"}.`
          : "Auto sync is off. Live punches are still sent; stored punches need the Sync button.",
      );
    }
    return this.getAutoSyncStatus();
  }

  getAutoSyncStatus(): AutoSyncStatus {
    return {
      ...this.autoSyncSettings,
      lastRunAt: this.autoSyncLastRunAt,
      nextRunAt: this.autoSyncNextRunAt,
    };
  }

  async applyConfig(config: ClientConfig): Promise<ConnectionStatus> {
    const previousUrl = this.webhookUrl;
    this.setWebhookFromConfig(config);
    this.activeConfig = config;
    if (this.desiredConfig) this.desiredConfig = config;

    if (this.webhookUrl !== previousUrl) {
      this.lastCredentialsSent = null;
      this.credentialsSyncSupported = true;
      logEvent("info", this.webhookUrl ? `Webhook URL set to ${this.webhookUrl}.` : "Webhook URL removed.");
    }
    if (this.client?.isConnected) {
      await this.startWebhookListener();
      if (this.webhookUrl && this.webhookUrl !== previousUrl) {
        this.notifyHms("connected", config.ip);
        void this.autoSync("webhook-set");
      }
    }

    return this.getStatus();
  }

  /**
   * Connects to the device and keeps the connection alive from then on.
   * With `retry`, a failed first attempt keeps retrying in the background
   * (used at startup, when the device may not be reachable yet).
   */
  async connect(
    config: ClientConfig,
    options: { retry?: boolean } = {},
  ): Promise<ConnectionStatus> {
    await this.disconnect();
    this.lastError = null;
    this.setWebhookFromConfig(config);
    this.connecting = true;

    try {
      await this.openClient(config);
      this.desiredConfig = config;
      logEvent(
        "info",
        `Connected to the device at ${config.ip}:${config.port}` +
          (this.webhookUrl ? "." : ". No webhook URL is set, so punches are not forwarded."),
      );
      this.notifyHms("connected", config.ip);
      void this.autoSync("connect");
      return this.getStatus();
    } catch (err) {
      this.lastError = formatError(err);
      logEvent(
        "error",
        `Could not connect to the device at ${config.ip}:${config.port}: ${this.lastError}.` +
          (options.retry ? " Retrying in the background." : ""),
      );
      if (options.retry) {
        this.desiredConfig = config;
        this.activeConfig = config;
        this.scheduleReconnect();
      }
      throw new Error(this.lastError);
    } finally {
      this.connecting = false;
    }
  }

  async disconnect(): Promise<ConnectionStatus> {
    this.desiredConfig = null;
    this.cancelReconnect();
    this.stopHeartbeat();
    const client = this.client;
    const wasActive = Boolean(client?.isConnected) || this.reconnectAttempt > 0;
    this.client = null;
    if (wasActive) logEvent("info", "Disconnected from the device on request.");
    // While reconnecting, the lost link was already reported.
    if (client?.isConnected && this.activeConfig) {
      this.notifyHms("disconnected", this.activeConfig.ip, "Disconnected from the device on request.");
    }
    if (client?.isConnected) {
      try {
        await client.disconnect();
      } catch (err) {
        this.lastError = formatError(err);
      }
    }
    this.activeConfig = null;
    this.deviceInfo = null;
    this.resetWebhookState();
    return this.getStatus();
  }

  async refreshInfo(): Promise<ConnectionStatus> {
    if (!this.client?.isConnected) {
      throw new Error("Not connected to a device");
    }
    this.lastError = null;
    try {
      this.deviceInfo = await this.client.getInfo();
      return this.getStatus();
    } catch (err) {
      this.lastError = formatError(err);
      throw new Error(this.lastError);
    }
  }

  async resetDevice(): Promise<ConnectionStatus> {
    if (!this.client?.isConnected) {
      throw new Error("Not connected to a device");
    }
    this.lastError = null;
    try {
      await this.client.resetDevice();
      this.deviceInfo = await this.client.getInfo();
      this.clearWebhookLog();
      return this.getStatus();
    } catch (err) {
      this.lastError = formatError(err);
      throw new Error(this.lastError);
    }
  }

  /**
   * Downloads the device log and forwards it to the webhook in batches.
   * `incremental` sends only records newer than the last fully delivered
   * sync (used for the automatic catch-up after a reconnect).
   */
  async syncAttendances(
    options: { incremental?: boolean } = {},
  ): Promise<SyncAttendanceResult> {
    if (!this.client?.isConnected) {
      throw new Error("Not connected to a device");
    }
    if (!this.webhookUrl) {
      throw new Error("Webhook URL is not configured");
    }
    if (this.sync.inProgress) {
      throw new Error("Attendance sync is already in progress");
    }

    const url = this.webhookUrl;
    const deviceIp = this.activeConfig!.ip;
    const started = performance.now();
    const errors: string[] = [];

    this.sync = {
      inProgress: true,
      phase: "downloading",
      total: 0,
      processed: 0,
      sent: 0,
      failed: 0,
      lastError: null,
    };

    try {
      const allRecords = await this.client.getAttendances((received, total) => {
        this.sync = {
          ...this.sync,
          phase: "downloading",
          total,
          processed: received,
        };
      });

      const since =
        options.incremental && this.lastSyncedRecordMs !== null
          ? this.lastSyncedRecordMs - CATCH_UP_OVERLAP_MS
          : null;
      // A scheduled run with nothing new on the device has nothing to send.
      const nothingNew =
        since !== null &&
        this.lastSyncedCount === allRecords.length &&
        !allRecords.some((record) => record.recordTime.getTime() > this.lastSyncedRecordMs!);
      const records =
        since === null
          ? allRecords
          : nothingNew
            ? []
            : allRecords.filter((record) => record.recordTime.getTime() >= since);

      this.sync = {
        ...this.sync,
        phase: "uploading",
        total: records.length,
        processed: 0,
      };

      const items = records.map((record) => toAttendanceWebhookItem(record, deviceIp));

      // Newest first for the on-screen attendance log.
      const recentFromSync = [...records]
        .sort((a, b) => b.recordTime.getTime() - a.recordTime.getTime())
        .slice(0, MAX_RECENT_PASSES)
        .map((record) => ({
          userId: record.deviceUserId,
          attTime: record.recordTime.toISOString(),
          delivered: false as boolean,
          deviceIp,
          punch: record.punch,
        }));

      const { sent, error } = await sendWebhookInBatches(url, items, {
        secret: this.webhookSecret ?? undefined,
        onProgress: (count) => {
          this.sync = { ...this.sync, processed: count, sent: count };
        },
      });
      const failed = items.length - sent;
      const message = error ? formatError(error) : null;
      if (message) errors.push(message);

      this.sync = {
        ...this.sync,
        processed: sent,
        sent,
        failed,
        lastError: message,
      };
      this.webhookPassesForwarded += sent;

      if (!error) {
        // Everything on the device up to here is now on the server.
        if (allRecords.length > 0) {
          this.lastSyncedCount = allRecords.length;
          this.lastSyncedRecordMs = allRecords.reduce(
            (max, record) => Math.max(max, record.recordTime.getTime()),
            0,
          );
        }
        void this.syncCredentialsToHms();
        // The sync covered any live punches still waiting for redelivery.
        this.pendingPasses = [];
        this.webhookLastError = null;
      } else {
        this.webhookLastError = message;
      }

      if (sent > 0) {
        this.webhookLastDeliveredAt = new Date().toISOString();
      }
      if (recentFromSync.length > 0) {
        const deliveredAt = this.webhookLastDeliveredAt ?? undefined;
        const fresh: WebhookPassRecord[] = recentFromSync.map((pass) =>
          error
            ? { ...pass, delivered: false, error: message ?? undefined }
            : { ...pass, delivered: true, deliveredAt },
        );
        if (since === null) {
          this.recentPasses = fresh;
        } else {
          const seen = new Set(fresh.map((pass) => `${pass.userId}|${pass.attTime}`));
          this.recentPasses = [
            ...fresh,
            ...this.recentPasses.filter((pass) => !seen.has(`${pass.userId}|${pass.attTime}`)),
          ]
            .sort((a, b) => new Date(b.attTime).getTime() - new Date(a.attTime).getTime())
            .slice(0, MAX_RECENT_PASSES);
        }
        this.webhookLastPassAt = this.recentPasses[0]?.attTime ?? this.webhookLastPassAt;
      }

      if (error) {
        logEvent(
          "error",
          `Sync stopped: ${sent} of ${records.length} punches sent to HMS, ${failed} not sent. ${message ?? ""}`.trim(),
        );
      } else if (records.length > 0 || !options.incremental) {
        logEvent("info", `Sync finished: ${sent} punch${sent === 1 ? "" : "es"} sent to HMS.`);
      }

      return {
        ok: this.sync.failed === 0,
        total: records.length,
        sent: this.sync.sent,
        failed: this.sync.failed,
        errors,
        durationMs: Math.round(performance.now() - started),
      };
    } catch (err) {
      const message = formatError(err);
      this.sync = { ...this.sync, lastError: message };
      logEvent("error", `Sync failed while reading the device: ${message}`);
      throw new Error(message);
    } finally {
      this.sync = { ...this.sync, inProgress: false, phase: "idle" };
    }
  }

  private requireClient(): ZKTecoClient {
    if (!this.client?.isConnected) {
      throw new Error("Not connected to a device");
    }
    return this.client;
  }

  /**
   * Tells HMS who has a fingerprint or card enrolled on the device, so the
   * employee list there can show it. Sends only when something changed.
   */
  private async syncCredentialsToHms(options: { force?: boolean } = {}): Promise<void> {
    const client = this.client;
    const url = this.webhookUrl;
    if (!client?.isConnected || !url || !this.credentialsSyncSupported) return;

    try {
      const users = await client.getUsers();
      // If the device cannot list templates, say nothing rather than report
      // everyone as having no fingerprint.
      const templates = await client.getFingerprintTemplates();
      const fingerprintByUid = summarizeFingerprintTemplates(templates);
      const items = users
        .filter((user) => user.userId)
        .map((user) => ({
          userId: user.userId,
          hasFingerprint: (fingerprintByUid.get(user.uid)?.length ?? 0) > 0,
          hasCard: Number(user.cardno ?? 0) > 0,
        }))
        .sort((a, b) => a.userId.localeCompare(b.userId));

      const fingerprint = JSON.stringify(items);
      if (!options.force && fingerprint === this.lastCredentialsSent) return;
      if (items.length === 0) return;

      const result = await postDeviceCredentials(url, items, this.webhookSecret ?? undefined);
      this.lastCredentialsSent = fingerprint;
      const withFinger = items.filter((item) => item.hasFingerprint).length;
      logEvent(
        "info",
        `Sent fingerprint status to HMS: ${withFinger} of ${items.length} device users have a fingerprint` +
          (result.unmapped > 0 ? `; ${result.unmapped} are not employees in HMS.` : "."),
      );
    } catch (err) {
      const message = formatError(err);
      if (/answered 404/.test(message)) {
        // An HMS without this feature: stop asking until the next connect.
        this.credentialsSyncSupported = false;
      }
      logEvent("warn", `Could not send fingerprint status to HMS: ${message}`);
    }
  }

  async listUsers() {
    const client = this.requireClient();
    const users = await client.getUsers();
    let fingerprintByUid = new Map<number, number[]>();

    try {
      const templates = await client.getFingerprintTemplates();
      fingerprintByUid = summarizeFingerprintTemplates(templates);
    } catch {
      // Some devices do not support bulk fingerprint template download.
    }

    return users.map((user) => ({
      uid: user.uid,
      role: user.role,
      name: user.name,
      password: user.password,
      cardno: user.cardno,
      userId: user.userId,
      fingerprintCount: fingerprintByUid.get(user.uid)?.length ?? 0,
      fingerprintIndices: fingerprintByUid.get(user.uid) ?? [],
    }));
  }

  async createUser(input: UserWriteInput) {
    const payload: CreateUserInput = {
      userId: input.userId.trim(),
      name: input.name.trim(),
      password: input.password,
      cardno: input.cardno,
      role: input.role,
    };
    if (!payload.userId || !payload.name) {
      throw new Error("User ID and name are required");
    }
    return this.requireClient().createUser(payload);
  }

  async updateUser(userId: string, input: UserWriteInput | Omit<UserWriteInput, "userId">) {
    const payload: UpdateUserInput = {
      userId: "userId" in input && input.userId ? input.userId.trim() : undefined,
      name: input.name?.trim(),
      password: input.password,
      cardno: input.cardno,
      role: input.role,
    };
    return this.requireClient().updateUser(userId.trim(), payload);
  }

  async deleteUser(userId: string) {
    await this.requireClient().deleteUser(userId.trim());
  }

  async getUserPunchHistory(
    userId: string,
    options: { from?: string; to?: string } = {},
  ): Promise<PunchRecord[]> {
    const client = this.requireClient();
    const from = options.from ? new Date(options.from) : undefined;
    const to = options.to ? new Date(options.to) : undefined;
    const records = await client.getUserAttendances(userId.trim(), { from, to });
    return records
      .map(serializePunchRecord)
      .sort(
        (a, b) => new Date(b.recordTime).getTime() - new Date(a.recordTime).getTime(),
      );
  }

  async deleteUserPunch(input: {
    userId: string;
    recordTime: string;
    userSn?: number;
  }): Promise<void> {
    const client = this.requireClient();
    await client.deleteAttendanceRecord({
      userId: input.userId.trim(),
      recordTime: new Date(input.recordTime),
      userSn: input.userSn,
    });
  }

  async importUsers(options: ImportUsersOptions): Promise<ImportUsersResult> {
    const started = performance.now();
    const rows = parseUsersCsv(options.csv);
    if (rows.length === 0) {
      throw new Error("CSV has no valid user rows");
    }

    const client = this.requireClient();
    const existing = await client.getUsers();
    const existingIds = new Set(existing.map((user) => user.userId));

    let updated = 0;
    let skipped = 0;
    let failed = 0;
    const errors: string[] = [];
    const toCreate: typeof rows = [];

    for (const row of rows) {
      if (!existingIds.has(row.userId)) {
        existingIds.add(row.userId);
        toCreate.push(row);
        continue;
      }
      if (!options.updateExisting) {
        skipped++;
        continue;
      }
      try {
        await client.updateUser(row.userId, toUpdateUserInput(row));
        updated++;
      } catch (err) {
        failed++;
        if (errors.length < 10) {
          errors.push(`${row.userId}: ${formatError(err)}`);
        }
      }
    }

    // Writes in device batches of 5: one disable/refresh/enable cycle and
    // a single user-table download for the whole import instead of per user.
    const result = await client.createUsers(toCreate.map(toCreateUserInput), {
      batchSize: 5,
    });
    const created = result.created.length;
    failed += result.failed.length;
    for (const failure of result.failed) {
      if (errors.length < 10) {
        errors.push(`${failure.input.userId}: ${failure.error}`);
      }
    }

    return {
      ok: failed === 0,
      total: rows.length,
      created,
      updated,
      skipped,
      failed,
      errors,
      durationMs: Math.round(performance.now() - started),
    };
  }

  /**
   * Pulls the employee list from HMS and writes it onto the device: adds the
   * ones that are missing and fixes names that differ. Never deletes device
   * users, and never touches fingerprints, cards or passwords.
   */
  async loadUsersFromHms(): Promise<ImportUsersResult> {
    const started = performance.now();
    const client = this.requireClient();
    // An explicit employee list URL wins; otherwise it sits next to the webhook.
    const explicitUrl = normalizeWebhookUrl(this.activeConfig?.employeesUrl);
    if (explicitUrl && !isValidWebhookUrl(explicitUrl)) {
      throw new Error("Employee list URL must be a valid http:// or https:// URL");
    }
    if (!explicitUrl && !this.webhookUrl) {
      throw new Error("Set a webhook URL or an employee list URL on the Device tab first");
    }
    const employeesUrl = explicitUrl || deviceUsersUrlFor(this.webhookUrl!);

    let employees;
    try {
      employees = await fetchHmsDeviceUsers(employeesUrl, this.webhookSecret ?? undefined);
    } catch (err) {
      const message = formatError(err);
      logEvent("error", `Could not load employees from HMS: ${message}`);
      throw new Error(`Could not load employees from HMS: ${message}`);
    }

    // The device keeps names as plain ASCII, 24 characters at most.
    const deviceName = (name: string) => name.replace(/[^\x00-\x7F]/g, "").slice(0, 24).trim();

    const existing = new Map((await client.getUsers()).map((user) => [user.userId, user]));
    let updated = 0;
    let skipped = 0;
    let failed = 0;
    const errors: string[] = [];
    const toCreate: CreateUserInput[] = [];
    const seen = new Set<string>();

    for (const employee of employees) {
      if (seen.has(employee.userId)) continue;
      seen.add(employee.userId);

      if (!/^[\x21-\x7E]{1,9}$/.test(employee.userId)) {
        failed++;
        if (errors.length < 10) {
          errors.push(`${employee.userId}: the device only accepts IDs of up to 9 letters or digits`);
        }
        continue;
      }

      const name = deviceName(employee.name);
      const onDevice = existing.get(employee.userId);
      if (!onDevice) {
        toCreate.push({ userId: employee.userId, name });
        continue;
      }
      if (onDevice.name.trim() === name) {
        skipped++;
        continue;
      }
      try {
        await client.updateUser(employee.userId, { name });
        updated++;
      } catch (err) {
        failed++;
        if (errors.length < 10) errors.push(`${employee.userId}: ${formatError(err)}`);
      }
    }

    const result = await client.createUsers(toCreate, { batchSize: 5 });
    const created = result.created.length;
    failed += result.failed.length;
    for (const failure of result.failed) {
      if (errors.length < 10) errors.push(`${failure.input.userId}: ${failure.error}`);
    }

    void this.syncCredentialsToHms({ force: true });
    logEvent(
      failed > 0 ? "warn" : "info",
      `Loaded employees from HMS: ${created} added, ${updated} renamed, ${skipped} already up to date` +
        (failed > 0 ? `, ${failed} failed.` : "."),
    );

    return {
      ok: failed === 0,
      total: seen.size,
      created,
      updated,
      skipped,
      failed,
      errors,
      durationMs: Math.round(performance.now() - started),
    };
  }

  async testConnection(config: ClientConfig): Promise<TestConnectionResult> {
    const url = normalizeWebhookUrl(config.webhookUrl);
    if (url && !isValidWebhookUrl(url)) {
      return {
        ok: false,
        error: "Webhook URL must be a valid http:// or https:// URL",
        durationMs: 0,
      };
    }

    const started = performance.now();
    const client = new ZKTecoClient(toClientOptions(config));

    try {
      await client.connect();
      const deviceInfo = await client.getInfo();
      const connectionType = client.connectionType!;
      await client.disconnect();
      return {
        ok: true,
        connectionType,
        deviceInfo,
        durationMs: Math.round(performance.now() - started),
      };
    } catch (err) {
      try {
        await client.disconnect();
      } catch {
        // ignore
      }
      return {
        ok: false,
        error: formatError(err),
        durationMs: Math.round(performance.now() - started),
      };
    }
  }
}
