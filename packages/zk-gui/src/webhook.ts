import { getVerifyModeLabel } from "@graphland/zkteco";
import type { AttendanceRecord, RealTimeLog } from "@graphland/zkteco";
import type { WebhookAttendanceItem, WebhookBody } from "./types.ts";

/** This app treats every device event as a punch; check-in/out is decided by the backend. */
const APP_PUNCH_LABEL = "punched";

const WEBHOOK_TIMEOUT_MS = 30000;
const WEBHOOK_ATTEMPTS = 3;
/** Keeps each request far below typical server body limits (~100 KB). */
export const WEBHOOK_BATCH_SIZE = 200;

class WebhookHttpError extends Error {
  readonly status: number;
  constructor(status: number, body: string) {
    super(body ? `Webhook returned ${status}: ${body.slice(0, 200)}` : `Webhook returned ${status}`);
    this.status = status;
  }
}

async function postWebhook(
  url: string,
  items: WebhookBody,
  secret: string,
): Promise<void> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "Graphland-ZKT-Client/1.0",
  };
  if (secret) {
    headers.Authorization = `Bearer ${secret}`;
  }

  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(items),
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new WebhookHttpError(response.status, body);
  }
}

/** Sends one request, retrying network errors and 5xx/429 responses. */
export async function sendWebhookBatch(
  url: string,
  items: WebhookBody,
  options?: { secret?: string },
): Promise<void> {
  const secret = normalizeWebhookSecret(options?.secret);
  let lastError: unknown;
  for (let attempt = 1; attempt <= WEBHOOK_ATTEMPTS; attempt++) {
    try {
      await postWebhook(url, items, secret);
      return;
    } catch (err) {
      lastError = err;
      const retryable =
        !(err instanceof WebhookHttpError) || err.status >= 500 || err.status === 429;
      if (!retryable || attempt === WEBHOOK_ATTEMPTS) break;
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Sends items in order, `WEBHOOK_BATCH_SIZE` per request. Stops at the first
 * batch that still fails after retries and reports how many were delivered.
 */
export async function sendWebhookInBatches(
  url: string,
  items: WebhookBody,
  options?: { secret?: string; onProgress?: (sent: number) => void },
): Promise<{ sent: number; error: Error | null }> {
  let sent = 0;
  for (let offset = 0; offset < items.length; offset += WEBHOOK_BATCH_SIZE) {
    const batch = items.slice(offset, offset + WEBHOOK_BATCH_SIZE);
    try {
      await sendWebhookBatch(url, batch, { secret: options?.secret });
    } catch (err) {
      return { sent, error: err instanceof Error ? err : new Error(String(err)) };
    }
    sent += batch.length;
    options?.onProgress?.(sent);
  }
  return { sent, error: null };
}

export function toWebhookItem(input: {
  userId: string | number;
  recordTime: Date;
  deviceIp: string;
  source: "pass" | "sync";
  punch?: number;
  status?: number;
  userSn?: number;
}): WebhookAttendanceItem {
  const sentAt = new Date().toISOString();
  const item: WebhookAttendanceItem = {
    userId: input.userId,
    recordTime: input.recordTime.toISOString(),
    deviceIp: input.deviceIp,
    source: input.source,
    sentAt,
  };

  if (input.punch !== undefined) {
    item.punch = input.punch;
    item.punchLabel = APP_PUNCH_LABEL;
  }
  if (input.status !== undefined) {
    item.status = input.status;
    item.statusLabel = getVerifyModeLabel(input.status);
  }
  if (input.userSn !== undefined) {
    item.userSn = input.userSn;
  }

  return item;
}

export function toPassWebhookItem(log: RealTimeLog, deviceIp: string): WebhookAttendanceItem {
  return toWebhookItem({
    userId: log.userId,
    recordTime: log.attTime,
    deviceIp,
    source: "pass",
    punch: log.punch,
    status: log.status,
  });
}

export function toAttendanceWebhookItem(
  record: AttendanceRecord,
  deviceIp: string,
): WebhookAttendanceItem {
  return toWebhookItem({
    userId: record.deviceUserId,
    recordTime: record.recordTime,
    deviceIp,
    source: "sync",
    punch: record.punch,
    status: record.status,
    userSn: record.userSn,
  });
}

/** HMS serves the employee list next to the punch-ingest address. */
export function deviceUsersUrlFor(webhookUrl: string): string {
  return new URL("attendance-device-users", webhookUrl).toString();
}

export interface WebhookTestOutcome {
  ok: boolean;
  message: string;
  url: string;
  status?: number;
  durationMs: number;
}

const WEBHOOK_TEST_TIMEOUT_MS = 8000;

/**
 * Checks that the webhook address answers and accepts the secret, by sending
 * an empty list of punches — HMS stores nothing for it.
 */
export async function testWebhook(webhookUrl: string, secret?: string): Promise<WebhookTestOutcome> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "Graphland-ZKT-Client/1.0",
  };
  const token = normalizeWebhookSecret(secret);
  if (token) headers.Authorization = `Bearer ${token}`;

  const startedAt = Date.now();
  let response: Response;
  try {
    response = await fetch(webhookUrl, {
      method: "POST",
      headers,
      body: "[]",
      signal: AbortSignal.timeout(WEBHOOK_TEST_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    return {
      ok: false,
      url: webhookUrl,
      durationMs: Date.now() - startedAt,
      message: timedOut
        ? `HMS did not answer within ${WEBHOOK_TEST_TIMEOUT_MS / 1000} seconds. It may be down or unreachable from this computer.`
        : "HMS is down or unreachable: nothing answered at that address. Check that the server is running and the URL is right.",
    };
  }

  const durationMs = Date.now() - startedAt;
  const status = response.status;
  let message: string;
  if (response.ok) {
    message = token
      ? "HMS is up and accepted the secret."
      : "HMS is up. No secret was sent, and none was asked for.";
  } else if (status === 401 || status === 403) {
    message = token
      ? "HMS is up, but it did not accept the webhook secret."
      : "HMS is up, but it needs a webhook secret and none is set.";
  } else if (status === 404) {
    message = "A server answered, but the webhook address does not exist on it. Check the URL path.";
  } else if (status >= 500) {
    message = `HMS answered with an error (${status}). It is running but something is wrong on the server.`;
  } else {
    message = `HMS answered ${status}, which is not what a working webhook returns.`;
  }
  return { ok: response.ok, url: webhookUrl, status, durationMs, message };
}

export interface ClientEvent {
  event: "connected" | "disconnected";
  deviceIp: string;
  message?: string;
}

/**
 * Tells HMS the device link came up or went down, for its Punch Log.
 * Informational only: never throws, and an HMS without this address is fine.
 */
export async function postClientEvent(
  webhookUrl: string,
  event: ClientEvent,
  secret?: string,
): Promise<void> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "Graphland-ZKT-Client/1.0",
  };
  const token = normalizeWebhookSecret(secret);
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    await fetch(new URL("attendance-client-events", webhookUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ ...event, message: event.message?.slice(0, 500) }),
      signal: AbortSignal.timeout(WEBHOOK_TEST_TIMEOUT_MS),
    });
  } catch {
    // Punch delivery reports an unreachable HMS on its own.
  }
}

export interface DeviceCredentialItem {
  userId: string;
  hasFingerprint: boolean;
  hasCard: boolean;
}

/** Tells HMS which device users have a fingerprint / card enrolled. */
export async function postDeviceCredentials(
  webhookUrl: string,
  items: DeviceCredentialItem[],
  secret?: string,
): Promise<{ received: number; updated: number; unmapped: number }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "Graphland-ZKT-Client/1.0",
  };
  const token = normalizeWebhookSecret(secret);
  if (token) headers.Authorization = `Bearer ${token}`;

  const url = new URL("attendance-device-credentials", webhookUrl).toString();
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(items),
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`the server answered ${response.status} (${url})`);
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return {
    received: Number(data.received ?? items.length),
    updated: Number(data.updated ?? 0),
    unmapped: Number(data.unmapped ?? 0),
  };
}

export interface HmsDeviceUser {
  userId: string;
  name: string;
}

/** Fetches the employees HMS wants enrolled on the device. */
export async function fetchHmsDeviceUsers(
  url: string,
  secret?: string,
): Promise<HmsDeviceUser[]> {
  const headers: Record<string, string> = { "User-Agent": "Graphland-ZKT-Client/1.0" };
  const token = normalizeWebhookSecret(secret);
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(url, { headers, signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) });
  if (!response.ok) {
    const hint =
      response.status === 401 || response.status === 403
        ? "the webhook secret was not accepted"
        : response.status === 404
          ? "that address does not exist on the server"
          : `the server answered ${response.status}`;
    throw new Error(`${hint} (${url})`);
  }
  const data = (await response.json()) as unknown;
  if (!Array.isArray(data)) {
    throw new Error(`HMS did not return an employee list from ${url}`);
  }
  return data
    .map((item) => {
      const row = (item ?? {}) as Record<string, unknown>;
      return { userId: String(row.userId ?? "").trim(), name: String(row.name ?? "").trim() };
    })
    .filter((user) => user.userId !== "");
}

export function normalizeWebhookUrl(value: string | undefined): string {
  return value?.trim() ?? "";
}

export function normalizeWebhookSecret(value: string | undefined): string {
  return value?.trim() ?? "";
}

export function isValidWebhookUrl(value: string): boolean {
  if (!value) return true;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}
