import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { TcpTransport } from "../src/transport/tcp.ts";
import { createTCPHeader } from "../src/protocol.ts";
import { COMMANDS, MAX_CHUNK } from "../src/constants.ts";
import type { RealTimeLog } from "../src/types.ts";

/**
 * Fake device that behaves like real firmware on the wire:
 * - large datasets are served as PREPARE_DATA → DATA → ACK_OK per chunk
 * - replies are deliberately split across TCP segments
 * - a live attendance event can be injected at any moment
 */
const SESSION = 77;
const RECORD_SIZE = 40;
const RECORD_COUNT = 4000; // 160 KB → three chunks

function buildDataset(): Buffer {
  const body = Buffer.alloc(4 + RECORD_COUNT * RECORD_SIZE);
  body.writeUInt32LE(RECORD_COUNT * RECORD_SIZE, 0);
  for (let i = 0; i < RECORD_COUNT; i++) {
    body.writeUInt16LE(i % 65535, 4 + i * RECORD_SIZE);
  }
  return body;
}

function eventFrame(userId: string): Buffer {
  const body = Buffer.alloc(52);
  body.write(userId, 0, "ascii");
  body[24] = 1;
  body[25] = 0;
  Buffer.from([26, 12, 19, 9, 30, 15]).copy(body, 26);
  const frame = createTCPHeader(COMMANDS.CMD_REG_EVENT, 0, 0, body);
  frame.writeUInt16LE(COMMANDS.EF_ATTLOG, 12); // session field carries the event flag
  return frame;
}

const dataset = buildDataset();
let server: net.Server;
let port: number;
let device: net.Socket | null = null;
let eventAcks = 0;
/** Command id that should be answered with a live event squeezed in first. */
let injectEventBefore = 0;

/** Writes a buffer in two segments to exercise reassembly. */
function writeSplit(socket: net.Socket, buf: Buffer) {
  const cut = Math.max(1, Math.floor(buf.length / 3));
  socket.write(buf.subarray(0, cut));
  setTimeout(() => socket.write(buf.subarray(cut)), 5);
}

beforeAll(async () => {
  server = net.createServer((socket) => {
    device = socket;
    socket.on("error", () => {});
    let rx = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 16) {
        const length = rx.readUInt32LE(4);
        if (rx.length < 8 + length) break;
        const packet = rx.subarray(0, 8 + length);
        rx = rx.subarray(8 + length);
        const commandId = packet.readUInt16LE(8);
        const replyId = packet.readUInt16LE(14);
        const reply = (cmd: number, data: Buffer | string = "") =>
          createTCPHeader(cmd, SESSION, replyId - 1, data);

        if (commandId === COMMANDS.CMD_ACK_OK) {
          eventAcks++;
          continue;
        }
        if (commandId === injectEventBefore) {
          injectEventBefore = 0;
          socket.write(eventFrame("42"));
        }
        if (commandId === COMMANDS.CMD_DATA_WRRQ) {
          const size = Buffer.alloc(9);
          size.writeUInt32LE(dataset.length, 1);
          writeSplit(socket, reply(COMMANDS.CMD_ACK_OK, size));
        } else if (commandId === COMMANDS.CMD_DATA_RDY) {
          const start = packet.readUInt32LE(16);
          const size = packet.readUInt32LE(20);
          const prep = Buffer.alloc(8);
          prep.writeUInt32LE(size, 0);
          socket.write(reply(COMMANDS.CMD_PREPARE_DATA, prep));
          writeSplit(socket, reply(COMMANDS.CMD_DATA, dataset.subarray(start, start + size)));
          setTimeout(() => socket.write(reply(COMMANDS.CMD_ACK_OK)), 15);
        } else if (commandId === COMMANDS.CMD_GET_FREE_SIZES) {
          const info = Buffer.alloc(80);
          info.writeUInt32LE(RECORD_COUNT, 32);
          writeSplit(socket, reply(COMMANDS.CMD_ACK_OK, info));
        } else {
          writeSplit(socket, reply(COMMANDS.CMD_ACK_OK));
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

async function open(): Promise<TcpTransport> {
  const transport = new TcpTransport("127.0.0.1", port, 2000);
  await transport.connect();
  return transport;
}

describe("TCP transport framing", () => {
  test("downloads a multi-chunk dataset intact", async () => {
    const transport = await open();
    try {
      expect(dataset.length).toBeGreaterThan(MAX_CHUNK * 2);
      const progress: number[] = [];
      const result = await transport.getAttendances((received) => progress.push(received));
      expect(result.err ?? null).toBeNull();
      expect(result.data.equals(dataset)).toBe(true);
      expect(progress.length).toBe(3);
      // The session is still usable afterwards (no stale ACK left behind).
      expect((await transport.getInfo()).logCounts).toBe(RECORD_COUNT);
    } finally {
      await transport.disconnect();
    }
  });

  test("a live punch arriving mid-command is delivered and acknowledged, not mistaken for the reply", async () => {
    const transport = await open();
    try {
      const logs: RealTimeLog[] = [];
      await transport.getRealTimeLogs((log) => logs.push(log));
      eventAcks = 0;

      injectEventBefore = COMMANDS.CMD_FREE_DATA;
      const result = await transport.getAttendances();
      expect(result.data.equals(dataset)).toBe(true);

      injectEventBefore = COMMANDS.CMD_GET_FREE_SIZES;
      expect((await transport.getInfo()).logCounts).toBe(RECORD_COUNT);

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(logs.map((log) => log.userId)).toEqual(["42", "42"]);
      expect(logs[0]!.attTime.getFullYear()).toBe(2026);
      expect(eventAcks).toBe(2);
    } finally {
      await transport.disconnect();
    }
  });

  test("two events in one TCP segment are both delivered", async () => {
    const transport = await open();
    try {
      const logs: RealTimeLog[] = [];
      await transport.getRealTimeLogs((log) => logs.push(log));
      device!.write(Buffer.concat([eventFrame("7"), eventFrame("8")]));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(logs.map((log) => log.userId)).toEqual(["7", "8"]);
    } finally {
      await transport.disconnect();
    }
  });

  test("concurrent commands do not cross replies", async () => {
    const transport = await open();
    try {
      const [info, data, info2] = await Promise.all([
        transport.getInfo(),
        transport.getAttendances(),
        transport.getInfo(),
      ]);
      expect(info.logCounts).toBe(RECORD_COUNT);
      expect(info2.logCounts).toBe(RECORD_COUNT);
      expect(data.data.equals(dataset)).toBe(true);
    } finally {
      await transport.disconnect();
    }
  });

  test("a dropped connection fails the pending command immediately and marks the transport closed", async () => {
    const transport = await open();
    const started = Date.now();
    const pending = transport.executeCmd(COMMANDS.CMD_GET_TIME);
    device!.destroy();
    await expect(pending).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(transport.isOpen).toBe(false);
    await expect(transport.getInfo()).rejects.toThrow("Socket is not connected");
  });
});
