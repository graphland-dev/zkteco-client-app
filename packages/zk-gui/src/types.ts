import type {
  ConnectionType,
  DeviceInfo,
  UserRole,
  ZKTecoClientOptions,
} from "@graphland/zkteco";

export type ClientConfig = Required<Pick<ZKTecoClientOptions, "ip">> &
  Pick<
    ZKTecoClientOptions,
    "port" | "timeout" | "udpPort" | "commKey" | "openDoorDelaySec"
  > & {
    webhookUrl?: string;
    webhookSecret?: string;
    /** Where "Load from HMS" fetches employees. Blank = worked out from the webhook URL. */
    employeesUrl?: string;
  };

export interface WebhookPassRecord {
  userId: string | number;
  attTime: string;
  delivered: boolean;
  deliveredAt?: string;
  error?: string;
  deviceIp?: string;
  /** State selected on the device: 0 check-in, 1 check-out, 2 break-out, 3 break-in, 4 OT-in, 5 OT-out. */
  punch?: number;
}

export interface WebhookStatus {
  enabled: boolean;
  url: string | null;
  listening: boolean;
  passesForwarded: number;
  lastPassAt: string | null;
  lastDeliveredAt: string | null;
  lastError: string | null;
  recentPasses: WebhookPassRecord[];
  /** Live punches not yet delivered to the webhook; retried automatically. */
  pendingPasses?: number;
}

export interface ConnectionStatus {
  connected: boolean;
  connecting?: boolean;
  /** The link dropped (or never came up at startup) and is being restored. */
  reconnecting?: boolean;
  reconnectAttempt?: number;
  lastDisconnectedAt?: string | null;
  connectionType: ConnectionType | null;
  deviceInfo: DeviceInfo | null;
  lastError: string | null;
  config: ClientConfig | null;
  webhook: WebhookStatus;
  sync: SyncProgress;
}

export interface TestConnectionResult {
  ok: boolean;
  connectionType?: ConnectionType;
  deviceInfo?: DeviceInfo;
  error?: string;
  durationMs: number;
}

export interface TestWebhookResult {
  ok: boolean;
  /** Plain-language outcome, e.g. "HMS is up and accepted the secret." */
  message: string;
  url: string;
  status?: number;
  durationMs: number;
}

export interface WebhookAttendanceItem {
  userId: string | number;
  recordTime: string;
  punch?: number;
  punchLabel?: string;
  status?: number;
  statusLabel?: string;
  userSn?: number;
  deviceIp: string;
  source: "pass" | "sync";
  sentAt: string;
}

/** Webhook body is always a JSON array of attendance items. */
export type WebhookBody = WebhookAttendanceItem[];

export interface SyncProgress {
  inProgress: boolean;
  phase: "idle" | "downloading" | "uploading";
  total: number;
  processed: number;
  sent: number;
  failed: number;
  lastError: string | null;
}

export interface SyncAttendanceResult {
  ok: boolean;
  total: number;
  sent: number;
  failed: number;
  errors: string[];
  durationMs: number;
}

export interface DeviceUser {
  uid: number;
  role: number;
  name: string;
  password?: string;
  cardno?: number;
  userId: string;
  fingerprintCount?: number;
  fingerprintIndices?: number[];
}

export interface UserWriteInput {
  userId: string;
  name: string;
  password?: string;
  cardno?: number;
  role?: UserRole;
}

export interface PunchRecord {
  userSn?: number;
  deviceUserId: string | number;
  recordTime: string;
  punch?: number;
  punchLabel?: string;
  status?: number;
  statusLabel?: string;
}

export type {
  CsvUserRow,
  ImportUsersOptions,
  ImportUsersResult,
} from "./user-csv";

export interface AutoSyncSettings {
  /** Sync stored punches to HMS without anyone pressing Sync. */
  enabled: boolean;
  /** Minutes between scheduled syncs. */
  intervalMinutes: number;
}

export interface AutoSyncStatus extends AutoSyncSettings {
  lastRunAt: string | null;
  nextRunAt: string | null;
}

export type SystemLogLevel = "info" | "warn" | "error";

export interface SystemLogEntry {
  id: number;
  at: string;
  level: SystemLogLevel;
  message: string;
}
