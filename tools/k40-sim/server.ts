/**
 * Fake ZKTeco K40 for testing the client app without the real device.
 *
 *   bun run sim
 *
 * - Speaks the device protocol on TCP 4370 (ZK_SIM_PORT).
 * - Serves a control page on http://localhost:4380 (ZK_SIM_HTTP_PORT) where you
 *   press the fingerprint sensor, pull the network cable, freeze the device…
 * - Stands in for HMS at POST /hr/attendance-ingest on the same HTTP port, so
 *   you can see what the client app forwards.
 */
import net from "node:net";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMMANDS } from "../../packages/zkteco/src/constants.ts";
import {
  createTCPHeader,
  decodeUserData72,
  encodeAttendancesBuffer,
  encodeDeviceTime,
  parseAttendancesFromBuffer,
} from "../../packages/zkteco/src/protocol.ts";
import type { AttendanceRecord } from "../../packages/zkteco/src/types.ts";

const DEVICE_PORT = Number(process.env.ZK_SIM_PORT ?? 4370);
const HTTP_PORT = Number(process.env.ZK_SIM_HTTP_PORT ?? 4380);
const LOG_CAPACITY = 100000;

type Mode = "online" | "frozen" | "offline";

interface SimUser {
  uid: number;
  userId: string;
  name: string;
  /** Enrolled finger slots, 0–9. Empty = no fingerprint registered. */
  fingers: number[];
}

interface Link {
  socket: net.Socket;
  session: number;
  listening: boolean;
}

interface Activity {
  at: string;
  text: string;
}

const users: SimUser[] = [
  { uid: 1, userId: "1", name: "Rahim Uddin", fingers: [6] },
  { uid: 2, userId: "2", name: "Karim Hossain", fingers: [6, 7] },
  { uid: 3, userId: "3", name: "Nusrat Jahan", fingers: [6] },
  { uid: 4, userId: "4", name: "Tanvir Ahmed", fingers: [] },
  { uid: 5, userId: "5", name: "Sadia Islam", fingers: [] },
];

const records: AttendanceRecord[] = [];

// The device keeps its users, fingerprints and punches across restarts, like a
// real one. Delete the file (or use "Factory reset" on the page) to start over.
const STATE_FILE = process.env.ZK_SIM_STATE ?? join(import.meta.dir, ".k40-sim-state.json");
const SEED_USERS: SimUser[] = users.map((u) => ({ ...u, fingers: [...u.fingers] }));

function loadState(): void {
  try {
    if (!existsSync(STATE_FILE)) return;
    const saved = JSON.parse(readFileSync(STATE_FILE, "utf8")) as {
      users?: SimUser[];
      records?: Array<Omit<AttendanceRecord, "recordTime"> & { recordTime: string }>;
    };
    if (Array.isArray(saved.users)) {
      users.length = 0;
      users.push(...saved.users.map((u) => ({ ...u, fingers: u.fingers ?? [] })));
    }
    if (Array.isArray(saved.records)) {
      records.length = 0;
      records.push(...saved.records.map((r) => ({ ...r, recordTime: new Date(r.recordTime) })));
    }
    console.log(`[k40-sim] Restored ${users.length} users and ${records.length} punches from the last run`);
  } catch (err) {
    console.error(`[k40-sim] Could not read saved state: ${err instanceof Error ? err.message : err}`);
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function saveState(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      writeFileSync(STATE_FILE, JSON.stringify({ users, records }));
    } catch (err) {
      console.error(`[k40-sim] Could not save state: ${err instanceof Error ? err.message : err}`);
    }
  }, 200);
}
const links = new Set<Link>();
const activity: Activity[] = [];
let mode: Mode = "online";
let eventAcks = 0;
let nextSession = 1000;

const hms = {
  down: false,
  requests: 0,
  rejected: 0,
  duplicates: 0,
  seen: new Set<string>(),
  received: [] as Array<{
    userId: string;
    recordTime: string;
    source: string;
    receivedAt: string;
  }>,
  total: 0,
};

/** What the fake HMS says should be on the device. */
const hmsEmployees = [
  { userId: "1", name: "Rahim Uddin" },
  { userId: "2", name: "Karim Hossain (Renamed)" },
  { userId: "3", name: "Nusrat Jahan" },
  { userId: "1001", name: "New Hire One" },
  { userId: "1002", name: "New Hire Two" },
];

function note(text: string): void {
  activity.unshift({ at: new Date().toISOString(), text });
  activity.length = Math.min(activity.length, 40);
  console.log(`[k40-sim] ${text}`);
  saveState(); // every change to the device is announced through here
}

function userName(userId: string): string {
  return users.find((u) => u.userId === userId)?.name ?? `User ${userId}`;
}

// ---------------------------------------------------------------- datasets

function encodeUsers(): Buffer {
  const body = Buffer.concat(
    users.map((u) => {
      const buf = Buffer.alloc(72);
      buf.writeUInt16LE(u.uid, 0);
      buf.write(u.name.slice(0, 24), 11, "ascii");
      buf.write(u.userId.slice(0, 9), 48, "ascii");
      return buf;
    }),
  );
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** Fingerprint templates: [size u16][uid u16][finger u8][valid u8][template bytes]. */
function encodeFingerprintTemplates(): Buffer {
  const TEMPLATE_BYTES = 16; // placeholder data; only the index matters here
  const body = Buffer.concat(
    users.flatMap((u) =>
      u.fingers.map((finger) => {
        const buf = Buffer.alloc(6 + TEMPLATE_BYTES, 0xab);
        buf.writeUInt16LE(buf.length, 0);
        buf.writeUInt16LE(u.uid, 2);
        buf.writeUInt8(finger, 4);
        buf.writeUInt8(1, 5);
        return buf;
      }),
    ),
  );
  if (body.length === 0) return Buffer.alloc(0);
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

function datasetFor(request: Buffer): Buffer {
  const kind = request[1];
  if (kind === 0x0d) {
    return records.length ? encodeAttendancesBuffer(records, 40) : Buffer.alloc(0);
  }
  if (kind === 0x09) return encodeUsers();
  if (kind === 0x07) return encodeFingerprintTemplates();
  return Buffer.alloc(0);
}

// ------------------------------------------------------------- device link

interface LinkState {
  dataset: Buffer;
  upload: { size: number; chunks: Buffer[]; received: number } | null;
}

function handleCommand(link: Link, cmd: number, replyId: number, body: Buffer, state: LinkState): void {
  const reply = (command: number, data: Buffer | string = "") =>
    link.socket.write(createTCPHeader(command, link.session, replyId - 1, data));

  switch (cmd) {
    case COMMANDS.CMD_CONNECT:
      note("Client app connected");
      reply(COMMANDS.CMD_ACK_OK);
      return;
    case COMMANDS.CMD_EXIT:
      reply(COMMANDS.CMD_ACK_OK);
      return;
    case COMMANDS.CMD_GET_FREE_SIZES: {
      const info = Buffer.alloc(92);
      info.writeUInt32LE(users.length, 24);
      info.writeUInt32LE(records.length, 40);
      info.writeUInt32LE(LOG_CAPACITY, 72);
      reply(COMMANDS.CMD_ACK_OK, info);
      return;
    }
    case COMMANDS.CMD_GET_TIME: {
      const time = Buffer.alloc(4);
      time.writeUInt32LE(encodeDeviceTime(new Date()), 0);
      reply(COMMANDS.CMD_ACK_OK, time);
      return;
    }
    case COMMANDS.CMD_REG_EVENT:
      if (!link.listening) note("Client app is listening for live punches");
      link.listening = true;
      reply(COMMANDS.CMD_ACK_OK);
      return;
    case COMMANDS.CMD_DATA_WRRQ: {
      state.dataset = datasetFor(body);
      if (body[1] === 0x0d) note(`Client app is downloading ${records.length} attendance records`);
      if (state.dataset.length === 0) {
        reply(COMMANDS.CMD_ACK_OK);
        return;
      }
      const size = Buffer.alloc(9);
      size.writeUInt32LE(state.dataset.length, 1);
      reply(COMMANDS.CMD_ACK_OK, size);
      return;
    }
    case COMMANDS.CMD_DATA_RDY: {
      const start = body.readUInt32LE(0);
      const length = body.readUInt32LE(4);
      const prepare = Buffer.alloc(8);
      prepare.writeUInt32LE(length, 0);
      reply(COMMANDS.CMD_PREPARE_DATA, prepare);
      reply(COMMANDS.CMD_DATA, state.dataset.subarray(start, start + length));
      reply(COMMANDS.CMD_ACK_OK);
      return;
    }
    case COMMANDS.CMD_USER_WRQ: {
      if (body.length < 72) {
        reply(COMMANDS.CMD_ACK_ERROR);
        return;
      }
      const user = decodeUserData72(body.subarray(0, 72));
      const index = users.findIndex((u) => u.uid === user.uid);
      // Rewriting a user keeps their enrolled fingers, as on the real device.
      const next: SimUser = {
        uid: user.uid,
        userId: user.userId,
        name: user.name,
        fingers: index >= 0 ? users[index]!.fingers : [],
      };
      if (index >= 0) {
        users[index] = next;
        note(`Client app updated user ${next.name} (ID ${next.userId})`);
      } else {
        users.push(next);
        note(`Client app added user ${next.name} (ID ${next.userId})`);
      }
      reply(COMMANDS.CMD_ACK_OK);
      return;
    }
    case COMMANDS.CMD_DELETE_USER: {
      const uid = body.length >= 2 ? body.readUInt16LE(0) : -1;
      const index = users.findIndex((u) => u.uid === uid);
      if (index < 0) {
        reply(COMMANDS.CMD_ACK_ERROR);
        return;
      }
      const [removed] = users.splice(index, 1);
      note(`Client app deleted user ${removed!.name} (ID ${removed!.userId})`);
      reply(COMMANDS.CMD_ACK_OK);
      return;
    }
    case COMMANDS.CMD_PREPARE_DATA:
      // The client is about to upload a dataset (the attendance log, rewritten).
      state.upload = { size: body.length >= 4 ? body.readUInt32LE(0) : 0, chunks: [], received: 0 };
      reply(COMMANDS.CMD_ACK_OK);
      return;
    case COMMANDS.CMD_DATA: {
      const upload = state.upload;
      if (!upload) {
        reply(COMMANDS.CMD_ACK_ERROR);
        return;
      }
      upload.chunks.push(Buffer.from(body));
      upload.received += body.length;
      if (upload.received >= upload.size) {
        const uploaded = parseAttendancesFromBuffer(Buffer.concat(upload.chunks), 40);
        records.length = 0;
        records.push(...uploaded);
        state.upload = null;
        note(`Client app rewrote the attendance log (${uploaded.length} records)`);
      }
      reply(COMMANDS.CMD_ACK_OK);
      return;
    }
    case COMMANDS.CMD_CLEAR_ATTLOG:
      records.length = 0;
      note("Client app cleared the attendance log");
      reply(COMMANDS.CMD_ACK_OK);
      return;
    default:
      // Enable/disable, refresh, free data, etc.: accepted, no effect here.
      reply(COMMANDS.CMD_ACK_OK);
  }
}

const deviceServer = net.createServer((socket) => {
  if (mode === "offline") {
    socket.destroy();
    return;
  }
  const link: Link = { socket, session: nextSession++, listening: false };
  const state: LinkState = { dataset: Buffer.alloc(0), upload: null };
  links.add(link);
  socket.setNoDelay(true);
  socket.on("error", () => undefined);
  socket.on("close", () => {
    if (links.delete(link)) note("Client app disconnected");
  });

  let rx = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    rx = Buffer.concat([rx, chunk]);
    while (rx.length >= 16) {
      const length = rx.readUInt32LE(4);
      if (rx.length < 8 + length) break;
      const frame = rx.subarray(0, 8 + length);
      rx = rx.subarray(8 + length);
      const cmd = frame.readUInt16LE(8);
      if (cmd === COMMANDS.CMD_ACK_OK) {
        eventAcks++;
        continue;
      }
      if (mode === "frozen") continue; // device hangs: reads, never answers
      handleCommand(link, cmd, frame.readUInt16LE(14), frame.subarray(16), state);
    }
  });
});

function dropLinks(): void {
  for (const link of [...links]) link.socket.destroy();
}

function setMode(next: Mode): void {
  if (next === mode) return;
  mode = next;
  if (next === "offline") {
    note("Network cable pulled — device unreachable");
    dropLinks();
  } else if (next === "frozen") {
    note("Device frozen — connection stays open but nothing is answered");
  } else {
    note("Device back to normal");
  }
}

// ------------------------------------------------------------------ punches

function punch(userId: string, direction: number): AttendanceRecord {
  const now = new Date();
  now.setMilliseconds(0);
  const record: AttendanceRecord = {
    userSn: records.length + 1,
    deviceUserId: userId,
    recordTime: now,
    status: 1, // fingerprint
    punch: direction,
  };
  records.push(record);

  let delivered = 0;
  if (mode === "online") {
    const body = Buffer.alloc(52);
    body.write(userId, 0, "ascii");
    body[24] = 1;
    body[25] = direction;
    Buffer.from([
      now.getFullYear() % 100,
      now.getMonth() + 1,
      now.getDate(),
      now.getHours(),
      now.getMinutes(),
      now.getSeconds(),
    ]).copy(body, 26);
    for (const link of links) {
      if (!link.listening) continue;
      const frame = createTCPHeader(COMMANDS.CMD_REG_EVENT, 0, 0, body);
      frame.writeUInt16LE(COMMANDS.EF_ATTLOG, 12); // event type rides in the session field
      link.socket.write(frame);
      delivered++;
    }
  }
  note(
    `${userName(userId)} punched ${direction === 1 ? "out" : "in"} — ` +
      (delivered ? "sent live to the client app" : "stored on the device only"),
  );
  return record;
}

function seedOldRecords(count: number): void {
  const start = Date.now() - (count + 1) * 10 * 60 * 1000;
  for (let i = 0; i < count; i++) {
    const time = new Date(start + i * 10 * 60 * 1000);
    time.setMilliseconds(0);
    records.push({
      userSn: records.length + 1,
      deviceUserId: users[i % users.length]!.userId,
      recordTime: time,
      status: 1,
      punch: i % 2,
    });
  }
  note(`Added ${count} old records to the device log`);
}

// --------------------------------------------------------------------- http

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function snapshot() {
  const linkList = [...links];
  return {
    devicePort: DEVICE_PORT,
    httpPort: HTTP_PORT,
    mode,
    clientConnected: linkList.length > 0,
    clientListening: linkList.some((l) => l.listening),
    eventAcks,
    users,
    logCount: records.length,
    lastRecords: records
      .slice(-8)
      .reverse()
      .map((r) => ({
        userId: String(r.deviceUserId),
        name: userName(String(r.deviceUserId)),
        time: r.recordTime.toISOString(),
        punch: r.punch,
      })),
    activity,
    hms: {
      down: hms.down,
      requests: hms.requests,
      rejected: hms.rejected,
      duplicates: hms.duplicates,
      total: hms.total,
      received: hms.received.map((r) => ({ ...r, name: userName(r.userId) })),
    },
  };
}

async function ingest(req: Request): Promise<Response> {
  hms.requests++;
  if (hms.down) {
    hms.rejected++;
    return json({ message: "Simulated HMS outage" }, 503);
  }
  let items: unknown;
  try {
    items = await req.json();
  } catch {
    return json({ message: "Body must be JSON" }, 400);
  }
  if (!Array.isArray(items)) return json({ message: "Body must be an array" }, 400);

  let inserted = 0;
  let skipped = 0;
  const receivedAt = new Date().toISOString();
  for (const item of items as Array<Record<string, unknown>>) {
    const userId = String(item.userId ?? "");
    const recordTime = String(item.recordTime ?? "");
    const key = `${userId}|${recordTime}`;
    if (hms.seen.has(key)) {
      skipped++;
      continue;
    }
    hms.seen.add(key);
    inserted++;
    hms.received.unshift({ userId, recordTime, source: String(item.source ?? ""), receivedAt });
  }
  hms.received.length = Math.min(hms.received.length, 30);
  hms.total += inserted;
  hms.duplicates += skipped;
  note(`HMS received ${items.length} punch(es): ${inserted} new, ${skipped} duplicate`);
  return json({ received: items.length, inserted, skipped });
}

const page = Bun.file(join(import.meta.dir, "page.html"));

const httpServer = Bun.serve({
  port: HTTP_PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const post = req.method === "POST";
    const body = async () => (await req.json().catch(() => ({}))) as Record<string, unknown>;

    if (url.pathname === "/" && req.method === "GET") {
      return new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/api/state") return json(snapshot());
    if (url.pathname === "/hr/attendance-ingest" && post) return ingest(req);
    if (url.pathname === "/hr/attendance-device-credentials" && post) {
      const items = (await req.json().catch(() => [])) as Array<{ hasFingerprint?: boolean }>;
      const withFinger = Array.isArray(items) ? items.filter((i) => i.hasFingerprint).length : 0;
      note(`HMS was told ${withFinger} of ${Array.isArray(items) ? items.length : 0} device users have a fingerprint`);
      return json({ received: Array.isArray(items) ? items.length : 0, updated: 0, unmapped: 0 });
    }
    if (url.pathname === "/hr/attendance-device-users" && req.method === "GET") {
      // Stand-in for the HMS employee list the client app loads onto the device.
      note("Client app asked HMS for the employee list");
      return json(hmsEmployees);
    }

    if ((url.pathname === "/api/enroll" || url.pathname === "/api/unenroll") && post) {
      const input = await body();
      const user = users.find((u) => u.userId === String(input.userId ?? ""));
      if (!user) return json({ message: "Unknown user" }, 400);
      if (url.pathname === "/api/unenroll") {
        user.fingers = [];
        note(`Fingerprints removed for ${user.name}`);
      } else {
        // Right index first, then the other slots, like most people enrol.
        const free = [6, 7, 5, 8, 4, 9, 3, 2, 1, 0].find((slot) => !user.fingers.includes(slot));
        if (free === undefined) return json({ message: "All 10 fingers are already registered" }, 409);
        user.fingers = [...user.fingers, free].sort((a, b) => a - b);
        note(`Fingerprint registered for ${user.name} (${user.fingers.length} on file)`);
      }
      return json(snapshot());
    }
    if (url.pathname === "/api/punch" && post) {
      const input = await body();
      const userId = String(input.userId ?? "");
      const puncher = users.find((u) => u.userId === userId);
      if (!puncher) return json({ message: "Unknown user" }, 400);
      if (puncher.fingers.length === 0) {
        note(`${puncher.name} tried to punch but has no fingerprint registered`);
        return json({ ...snapshot(), rejected: "Fingerprint not registered" }, 200);
      }
      punch(userId, input.direction === 1 ? 1 : 0);
      return json(snapshot());
    }
    if (url.pathname === "/api/mode" && post) {
      const input = await body();
      if (input.mode === "online" || input.mode === "frozen" || input.mode === "offline") {
        setMode(input.mode);
      }
      return json(snapshot());
    }
    if (url.pathname === "/api/drop" && post) {
      note("Connection cut once (like a router restart)");
      dropLinks();
      return json(snapshot());
    }
    if (url.pathname === "/api/seed" && post) {
      const input = await body();
      seedOldRecords(Math.min(Math.max(Number(input.count) || 1000, 1), 20000));
      return json(snapshot());
    }
    if (url.pathname === "/api/hms" && post) {
      const input = await body();
      hms.down = input.down === true;
      note(hms.down ? "HMS is now down (returns 503)" : "HMS is back up");
      return json(snapshot());
    }
    if (url.pathname === "/api/factory-reset" && post) {
      users.length = 0;
      users.push(...SEED_USERS.map((u) => ({ ...u, fingers: [...u.fingers] })));
      records.length = 0;
      note("Factory reset — back to the five sample employees");
      return json(snapshot());
    }
    if (url.pathname === "/api/reset" && post) {
      records.length = 0;
      hms.seen.clear();
      hms.received.length = 0;
      hms.total = hms.requests = hms.rejected = hms.duplicates = 0;
      eventAcks = 0;
      note("Punches and the HMS inbox cleared (users kept)");
      return json(snapshot());
    }
    return json({ message: "Not found" }, 404);
  },
});

deviceServer.on("error", (err: NodeJS.ErrnoException) => {
  console.error(
    err.code === "EADDRINUSE"
      ? `[k40-sim] Port ${DEVICE_PORT} is already in use. Set ZK_SIM_PORT to another port.`
      : `[k40-sim] Device server error: ${err.message}`,
  );
  process.exit(1);
});

loadState();

deviceServer.listen(DEVICE_PORT, () => {
  console.log(`
  Fake K40 is running.

  Control page : http://localhost:${httpServer.port}
  Device       : 127.0.0.1  port ${DEVICE_PORT}
  Fake HMS URL : http://localhost:${httpServer.port}/hr/attendance-ingest

  In the client app, connect to IP 127.0.0.1 port ${DEVICE_PORT} and set the
  webhook URL to the fake HMS URL above.
`);
});
