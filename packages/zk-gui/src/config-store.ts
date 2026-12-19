import { join } from "node:path";
import { homedir } from "node:os";
import type { AutoSyncSettings, ClientConfig } from "./types.ts";

function configDir(): string {
  return process.env.ZK_CONFIG_DIR ?? join(homedir(), ".graphland-gkt-client");
}

function configPath(): string {
  return join(configDir(), "config.json");
}

export const DEFAULT_CONFIG: ClientConfig = {
  ip: "192.168.0.153",
  port: 4370,
  timeout: 10000,
  udpPort: 4000,
  commKey: 0,
  openDoorDelaySec: 3,
  webhookUrl: "",
  webhookSecret: "",
  employeesUrl: "",
};

export async function hasSavedConfig(): Promise<boolean> {
  try {
    return await Bun.file(configPath()).exists();
  } catch {
    return false;
  }
}

export async function loadConfig(): Promise<ClientConfig> {
  try {
    const file = Bun.file(configPath());
    if (!(await file.exists())) return { ...DEFAULT_CONFIG };
    const parsed = (await file.json()) as Partial<ClientConfig>;
    return { ...DEFAULT_CONFIG, ...parsed, ip: parsed.ip ?? DEFAULT_CONFIG.ip };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export async function saveConfig(config: ClientConfig): Promise<void> {
  const dir = configDir();
  await Bun.write(join(dir, ".keep"), "");
  await Bun.write(configPath(), JSON.stringify(config, null, 2));
}

export const DEFAULT_AUTO_SYNC: AutoSyncSettings = { enabled: true, intervalMinutes: 10 };
export const AUTO_SYNC_MIN_MINUTES = 1;
export const AUTO_SYNC_MAX_MINUTES = 1440;

function autoSyncPath(): string {
  return join(configDir(), "auto-sync.json");
}

export function normalizeAutoSync(input: Partial<AutoSyncSettings> | null | undefined): AutoSyncSettings {
  const minutes = Math.round(Number(input?.intervalMinutes));
  return {
    enabled: input?.enabled ?? DEFAULT_AUTO_SYNC.enabled,
    intervalMinutes: Number.isFinite(minutes)
      ? Math.min(AUTO_SYNC_MAX_MINUTES, Math.max(AUTO_SYNC_MIN_MINUTES, minutes))
      : DEFAULT_AUTO_SYNC.intervalMinutes,
  };
}

export async function loadAutoSync(): Promise<AutoSyncSettings> {
  try {
    const file = Bun.file(autoSyncPath());
    if (!(await file.exists())) return { ...DEFAULT_AUTO_SYNC };
    return normalizeAutoSync((await file.json()) as Partial<AutoSyncSettings>);
  } catch {
    return { ...DEFAULT_AUTO_SYNC };
  }
}

export async function saveAutoSync(settings: AutoSyncSettings): Promise<void> {
  await Bun.write(join(configDir(), ".keep"), "");
  await Bun.write(autoSyncPath(), JSON.stringify(settings, null, 2));
}
