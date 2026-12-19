import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SystemLogEntry, SystemLogLevel } from "./types.ts";

/**
 * A history of what the device service did: connects, drops, reconnect
 * attempts, sync results and delivery failures. Stored in a local SQLite
 * database next to the config, so it survives an app restart.
 */
const MAX_ROWS = 5000;
const DEFAULT_LIMIT = 500;
const PRUNE_EVERY = 100;

let db: Database | null = null;
let dbFailed = false;
let writesSincePrune = 0;
/** Used only if the database cannot be opened, so events are not lost outright. */
let memory: SystemLogEntry[] = [];

function configDir(): string {
  return process.env.ZK_CONFIG_DIR ?? join(homedir(), ".graphland-gkt-client");
}

export function systemLogPath(): string {
  return join(configDir(), "system-log.sqlite");
}

function open(): Database | null {
  if (db || dbFailed) return db;
  try {
    mkdirSync(configDir(), { recursive: true });
    const next = new Database(systemLogPath(), { create: true });
    next.run("PRAGMA journal_mode = WAL");
    next.run(`
      CREATE TABLE IF NOT EXISTS system_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL
      )
    `);
    db = next;
  } catch (err) {
    dbFailed = true;
    console.error(`ZK_SYSTEM_LOG_DB_FAILED=${err instanceof Error ? err.message : String(err)}`);
  }
  return db;
}

function prune(database: Database): void {
  database.run(
    "DELETE FROM system_log WHERE id <= (SELECT MAX(id) FROM system_log) - ?",
    [MAX_ROWS],
  );
}

export function logEvent(level: SystemLogLevel, message: string): void {
  const at = new Date().toISOString();
  try {
    const database = open();
    if (database) {
      database.run("INSERT INTO system_log (at, level, message) VALUES (?, ?, ?)", [
        at,
        level,
        message,
      ]);
      if (++writesSincePrune >= PRUNE_EVERY) {
        writesSincePrune = 0;
        prune(database);
      }
      return;
    }
  } catch (err) {
    // The log is best-effort; never let it break the device service.
    console.error(`ZK_SYSTEM_LOG_WRITE_FAILED=${err instanceof Error ? err.message : String(err)}`);
  }
  memory.push({ id: memory.length + 1, at, level, message });
  if (memory.length > DEFAULT_LIMIT) memory = memory.slice(-DEFAULT_LIMIT);
}

/** Newest first. */
export function getSystemLog(limit = DEFAULT_LIMIT): SystemLogEntry[] {
  try {
    const database = open();
    if (database) {
      return database
        .query("SELECT id, at, level, message FROM system_log ORDER BY id DESC LIMIT ?")
        .all(limit) as SystemLogEntry[];
    }
  } catch (err) {
    console.error(`ZK_SYSTEM_LOG_READ_FAILED=${err instanceof Error ? err.message : String(err)}`);
  }
  return [...memory].reverse().slice(0, limit);
}

export function clearSystemLog(): SystemLogEntry[] {
  memory = [];
  try {
    open()?.run("DELETE FROM system_log");
  } catch (err) {
    console.error(`ZK_SYSTEM_LOG_CLEAR_FAILED=${err instanceof Error ? err.message : String(err)}`);
  }
  return [];
}
