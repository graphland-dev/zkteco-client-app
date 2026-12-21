import net from "node:net";
import { makeCommKey, getReplyCommandId } from "../auth.ts";
import {
  COMMANDS,
  MAX_CHUNK,
  RECORD_PACKET_SIZE_TCP,
  REQUEST_DATA,
  USER_PACKET_SIZE_TCP,
  USHRT_MAX,
} from "../constants.ts";
import {
  createTCPHeader,
  decodeDeviceTime,
  decodeRealTimeEvents,
  encodeDeviceTime,
  exportErrorMessage,
  assertAckReply,
  parseAttendancesFromBuffer,
  parseUsersFromBuffer,
} from "../protocol.ts";
import type {
  DeviceInfo,
  ReadBufferResult,
  RealTimeLog,
  Transport,
} from "../types.ts";

const TCP_MAGIC = Buffer.from([0x50, 0x50, 0x82, 0x7d]);
/** Largest frame a device legitimately sends: one data chunk plus headers. */
const MAX_FRAME_LENGTH = MAX_CHUNK + 1024;
const SHORT_TIMEOUT_MS = 2000;
const MIN_CHUNK_TIMEOUT_MS = 10000;
const TRAILING_ACK_WAIT_MS = 1500;
const KEEPALIVE_IDLE_MS = 10000;

/** One protocol frame, with the 8-byte TCP prefix already removed. */
interface Frame {
  commandId: number;
  /** Command header (8 bytes) followed by the body. */
  payload: Buffer;
  /** Body only. */
  data: Buffer;
}

interface FrameWaiter {
  resolve: (frame: Frame) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * TCP transport for the ZKTeco protocol.
 *
 * - The byte stream is cut into frames by the length prefix, so a reply split
 *   across TCP segments (or several replies in one segment) is handled.
 * - Real-time events (CMD_REG_EVENT) are routed to the event callback and
 *   acknowledged; they are never mistaken for the reply to a command.
 * - Commands run one at a time, so a heartbeat, a sync and a user edit can be
 *   issued concurrently without their replies getting crossed.
 */
export class TcpTransport implements Transport {
  readonly ip: string;
  readonly userPacketSize = USER_PACKET_SIZE_TCP;
  readonly port: number;
  readonly timeout: number;
  readonly commKey: number;

  private sessionId = 0;
  private replyId = 0;
  private socket: net.Socket | null = null;
  private rx: Buffer = Buffer.alloc(0);
  private inbox: Frame[] = [];
  private waiter: FrameWaiter | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private eventCallback: ((log: RealTimeLog) => void) | null = null;

  constructor(ip: string, port: number, timeout: number, commKey = 0) {
    this.ip = ip;
    this.port = port;
    this.timeout = timeout;
    this.commKey = commKey;
  }

  get isOpen(): boolean {
    return this.socket !== null;
  }

  // --- socket lifecycle ---------------------------------------------------

  private createSocket(
    onError?: (error: Error) => void,
    onClose?: () => void,
  ): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      this.socket = socket;
      this.rx = Buffer.alloc(0);
      this.inbox = [];
      let settled = false;

      const connectTimer = setTimeout(() => {
        const err = Object.assign(
          new Error(`Timed out connecting to ${this.ip}:${this.port}`),
          { code: "ETIMEDOUT" },
        );
        socket.destroy(err);
      }, this.timeout || 10000);

      socket.on("error", (err) => {
        clearTimeout(connectTimer);
        // A socket that errored is finished. On Windows a reset arrives as
        // "error" well before "close", so mark it closed here, not only there.
        if (this.socket === socket) this.socket = null;
        onError?.(err);
        if (!settled) {
          settled = true;
          reject(err);
        }
        this.failWaiter(err);
      });

      socket.once("connect", () => {
        clearTimeout(connectTimer);
        settled = true;
        try {
          socket.setNoDelay(true);
          // Keeps NATs/switches from silently expiring an idle connection and
          // lets the OS notice a dead peer.
          socket.setKeepAlive(true, KEEPALIVE_IDLE_MS);
        } catch {
          // not supported on this runtime; the app-level heartbeat still works
        }
        resolve(socket);
      });

      socket.once("close", () => {
        clearTimeout(connectTimer);
        if (this.socket === socket) this.socket = null;
        this.failWaiter(new Error("Connection to the device was closed"));
        if (!settled) {
          settled = true;
          reject(new Error("Connection to the device was closed"));
        }
        onClose?.();
      });

      socket.on("data", (chunk: Buffer) => this.onData(chunk));
      socket.connect(this.port, this.ip);
    });
  }

  private closeSocket(): Promise<void> {
    return new Promise((resolve) => {
      const socket = this.socket;
      if (!socket) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        socket.destroy();
        resolve();
      }, SHORT_TIMEOUT_MS);
      socket.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.end();
    });
  }

  // --- framing ------------------------------------------------------------

  private onData(chunk: Buffer): void {
    this.rx = this.rx.length ? Buffer.concat([this.rx, chunk]) : chunk;

    for (;;) {
      if (this.rx.length < 8) return;

      if (this.rx.compare(TCP_MAGIC, 0, 4, 0, 4) !== 0) {
        // Out of sync: skip ahead to the next frame start.
        const next = this.rx.indexOf(TCP_MAGIC, 1);
        if (next < 0) {
          this.rx = this.rx.subarray(Math.max(0, this.rx.length - 3));
          return;
        }
        this.rx = this.rx.subarray(next);
        continue;
      }

      const length = this.rx.readUInt32LE(4);
      if (length < 8 || length > MAX_FRAME_LENGTH) {
        this.rx = this.rx.subarray(4);
        continue;
      }
      if (this.rx.length < 8 + length) return;

      const payload = Buffer.from(this.rx.subarray(8, 8 + length));
      this.rx = this.rx.subarray(8 + length);
      this.onFrame({
        commandId: payload.readUInt16LE(0),
        payload,
        data: payload.subarray(8),
      });
    }
  }

  private onFrame(frame: Frame): void {
    if (frame.commandId === COMMANDS.CMD_REG_EVENT) {
      this.onEvent(frame);
      return;
    }
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
      return;
    }
    this.inbox.push(frame);
  }

  private onEvent(frame: Frame): void {
    // Devices expect every event to be acknowledged; some stop sending (or
    // drop the session) when it is not.
    this.socket?.write(
      createTCPHeader(COMMANDS.CMD_ACK_OK, this.sessionId, USHRT_MAX - 1, ""),
    );

    const eventFlag = frame.payload.readUInt16LE(4);
    if (eventFlag !== COMMANDS.EF_ATTLOG || !this.eventCallback) return;

    let logs: RealTimeLog[] = [];
    try {
      logs = decodeRealTimeEvents(frame.data);
    } catch {
      return;
    }
    for (const log of logs) {
      try {
        this.eventCallback(log);
      } catch {
        // a faulty listener must not break the connection
      }
    }
  }

  private failWaiter(error: Error): void {
    const waiter = this.waiter;
    if (!waiter) return;
    this.waiter = null;
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }

  private nextFrame(timeoutMs: number, timeoutMessage: string): Promise<Frame> {
    const queued = this.inbox.shift();
    if (queued) return Promise.resolve(queued);
    if (!this.socket) return Promise.reject(new Error("Socket is not connected"));

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter?.timer === timer) this.waiter = null;
        reject(new Error(timeoutMessage));
      }, timeoutMs);
      this.waiter = { resolve, reject, timer };
    });
  }

  private write(buf: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.socket) return reject(new Error("Socket is not connected"));
      this.socket.write(buf, (err) => (err ? reject(err) : resolve()));
    });
  }

  /** Runs `fn` after every previously queued operation has finished. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // --- commands -----------------------------------------------------------

  private nextReplyId(): number {
    this.replyId = (this.replyId + 1) % USHRT_MAX;
    return this.replyId;
  }

  /** Sends one command and returns its reply. Caller must hold the queue. */
  private async cmd(
    command: number,
    data: Buffer | string = "",
  ): Promise<Buffer> {
    if (command === COMMANDS.CMD_CONNECT) {
      this.sessionId = 0;
      this.replyId = 0;
    } else {
      this.nextReplyId();
    }

    // Anything still queued belongs to an earlier exchange.
    this.inbox = [];

    const buf = createTCPHeader(command, this.sessionId, this.replyId, data);
    const short =
      command === COMMANDS.CMD_CONNECT || command === COMMANDS.CMD_EXIT;
    await this.write(buf);
    const frame = await this.nextFrame(
      short ? SHORT_TIMEOUT_MS : this.timeout || 10000,
      "TIMEOUT_ON_WRITING_MESSAGE",
    );

    const payload = frame.payload;
    const skipValidation =
      command === COMMANDS.CMD_CONNECT || command === COMMANDS.CMD_AUTH;
    if (!skipValidation) {
      assertAckReply(payload, exportErrorMessage(command));
    }
    if (command === COMMANDS.CMD_CONNECT && payload.length >= 6) {
      this.sessionId = payload.readUInt16LE(4);
    }
    return payload;
  }

  async executeCmd(
    command: number,
    data: Buffer | string = "",
  ): Promise<Buffer> {
    return this.exclusive(() => this.cmd(command, data));
  }

  private async readChunk(start: number, size: number): Promise<Buffer> {
    this.nextReplyId();
    const reqData = Buffer.alloc(8);
    reqData.writeUInt32LE(start, 0);
    reqData.writeUInt32LE(size, 4);
    await this.write(
      createTCPHeader(
        COMMANDS.CMD_DATA_RDY,
        this.sessionId,
        this.replyId,
        reqData,
      ),
    );

    const timeoutMs = Math.max(this.timeout, MIN_CHUNK_TIMEOUT_MS);
    let announced = false;
    for (;;) {
      const frame = await this.nextFrame(
        timeoutMs,
        "TIMEOUT WHEN RECEIVING PACKET",
      );

      if (frame.commandId === COMMANDS.CMD_DATA) {
        if (announced) {
          // PREPARE_DATA → DATA is followed by a closing ACK_OK; consume it so
          // it cannot be taken for the reply to the next command.
          await this.nextFrame(TRAILING_ACK_WAIT_MS, "no trailing ack").then(
            (trailing) => {
              if (trailing.commandId !== COMMANDS.CMD_ACK_OK) {
                this.inbox.unshift(trailing);
              }
            },
            () => undefined,
          );
        }
        return frame.data;
      }
      if (frame.commandId === COMMANDS.CMD_PREPARE_DATA) {
        announced = true;
        continue;
      }
      if (frame.commandId === COMMANDS.CMD_ACK_OK) {
        if (frame.data.length > 0) announced = true;
        continue;
      }
      throw new Error(
        `ERROR_IN_UNHANDLE_CMD ${exportErrorMessage(frame.commandId)}`,
      );
    }
  }

  /** Reads a whole dataset. Caller must hold the queue. */
  private async readWithBuffer(
    reqData: Buffer,
    onProgress?: (received: number, total: number) => void,
  ): Promise<ReadBufferResult> {
    if (!this.socket) throw new Error("Socket is not connected");

    this.nextReplyId();
    this.inbox = [];
    await this.write(
      createTCPHeader(
        COMMANDS.CMD_DATA_WRRQ,
        this.sessionId,
        this.replyId,
        reqData,
      ),
    );
    const first = await this.nextFrame(
      this.timeout || 10000,
      "TIMEOUT_IN_RECEIVING_RESPONSE_AFTER_REQUESTING_DATA",
    );

    // Small datasets come back inline.
    if (first.commandId === COMMANDS.CMD_DATA) {
      return { data: first.data };
    }

    const isError =
      first.commandId === COMMANDS.CMD_ACK_ERROR ||
      first.commandId === COMMANDS.CMD_ACK_ERROR_CMD ||
      first.commandId === COMMANDS.CMD_ACK_ERROR_INIT ||
      first.commandId === COMMANDS.CMD_ACK_ERROR_DATA;

    // Header-only reply with no size payload: the dataset is empty.
    // Some firmwares answer CMD_DATA_WRRQ on an empty table with an
    // undocumented ack (observed: 4991) instead of PREPARE_DATA.
    if (first.data.length < 5 && !isError) {
      return { data: Buffer.alloc(0) };
    }

    if (
      first.commandId !== COMMANDS.CMD_ACK_OK &&
      first.commandId !== COMMANDS.CMD_PREPARE_DATA
    ) {
      throw new Error(
        `ERROR_IN_UNHANDLE_CMD ${exportErrorMessage(first.commandId)}`,
      );
    }

    const size = first.data.readUInt32LE(1);
    const chunks: Buffer[] = [];
    let received = 0;
    try {
      for (let start = 0; start < size; start += MAX_CHUNK) {
        const chunk = await this.readChunk(
          start,
          Math.min(MAX_CHUNK, size - start),
        );
        chunks.push(chunk);
        received += chunk.length;
        onProgress?.(received, size);
      }
    } catch (err) {
      return {
        data: Buffer.concat(chunks),
        err: err instanceof Error ? err : new Error(String(err)),
      };
    }
    return { data: Buffer.concat(chunks) };
  }

  private readDataset(
    reqData: Buffer,
    onProgress?: (received: number, total: number) => void,
  ): Promise<ReadBufferResult> {
    return this.exclusive(async () => {
      await this.cmd(COMMANDS.CMD_FREE_DATA, "");
      const result = await this.readWithBuffer(reqData, onProgress);
      if (this.socket) {
        await this.cmd(COMMANDS.CMD_FREE_DATA, "").catch(() => undefined);
      }
      return result;
    });
  }

  async connect(
    onError?: (error: Error) => void,
    onClose?: () => void,
  ): Promise<void> {
    this.eventCallback = null;
    this.queue = Promise.resolve();
    await this.createSocket(onError, onClose);
    const reply = await this.cmd(COMMANDS.CMD_CONNECT, "");
    if (!reply || reply.length < 6) {
      throw new Error("NO_REPLY_ON_CMD_CONNECT");
    }

    const commandId = getReplyCommandId(reply);
    this.sessionId = reply.readUInt16LE(4);

    if (commandId === COMMANDS.CMD_ACK_UNAUTH) {
      const authReply = await this.cmd(
        COMMANDS.CMD_AUTH,
        makeCommKey(this.commKey, this.sessionId),
      );
      if (getReplyCommandId(authReply) === COMMANDS.CMD_ACK_UNAUTH) {
        throw new Error(
          "Invalid communication key (commKey). Set the correct commKey in ZKTecoClient options.",
        );
      }
      assertAckReply(authReply, "CMD_AUTH");
    } else if (commandId !== COMMANDS.CMD_ACK_OK) {
      throw new Error(
        `Invalid connect response: ${exportErrorMessage(commandId)} (wrong port or not a ZKTeco device?)`,
      );
    }
  }

  async disconnect(): Promise<void> {
    this.eventCallback = null;
    if (this.socket && !this.waiter) {
      // Say goodbye only when no other exchange is mid-flight.
      try {
        await this.cmd(COMMANDS.CMD_EXIT, "");
      } catch {
        // ignore
      }
    }
    await this.closeSocket();
  }

  async freeData(): Promise<Buffer> {
    return this.executeCmd(COMMANDS.CMD_FREE_DATA, "");
  }

  async disableDevice(): Promise<Buffer> {
    return this.executeCmd(
      COMMANDS.CMD_DISABLEDEVICE,
      REQUEST_DATA.DISABLE_DEVICE,
    );
  }

  async enableDevice(): Promise<Buffer> {
    return this.executeCmd(COMMANDS.CMD_ENABLEDEVICE, "");
  }

  async refreshData(): Promise<Buffer> {
    return this.executeCmd(COMMANDS.CMD_REFRESHDATA, "");
  }

  async getInfo(): Promise<DeviceInfo> {
    const data = await this.executeCmd(COMMANDS.CMD_GET_FREE_SIZES, "");
    if (data.length < 76) {
      throw new Error(
        "Invalid getInfo response: payload too short (wrong port or not a ZKTeco device?)",
      );
    }
    return {
      userCounts: data.readUIntLE(24, 4),
      logCounts: data.readUIntLE(40, 4),
      logCapacity: data.readUIntLE(72, 4),
    };
  }

  async getUsers(): Promise<ReadBufferResult> {
    return this.readDataset(REQUEST_DATA.GET_USERS);
  }

  async getFingerprintTemplates(): Promise<ReadBufferResult> {
    return this.readDataset(REQUEST_DATA.GET_FINGERPRINT_TEMPLATES);
  }

  async getAttendances(
    onProgress?: (received: number, total: number) => void,
  ): Promise<ReadBufferResult> {
    return this.readDataset(REQUEST_DATA.GET_ATTENDANCE_LOGS, onProgress);
  }

  async clearAttendanceLog(): Promise<Buffer> {
    return this.executeCmd(COMMANDS.CMD_CLEAR_ATTLOG, "");
  }

  async clearDeviceData(): Promise<Buffer> {
    return this.executeCmd(COMMANDS.CMD_CLEAR_DATA, "");
  }

  async sendWithBuffer(buffer: Buffer): Promise<void> {
    return this.exclusive(async () => {
      await this.cmd(COMMANDS.CMD_FREE_DATA, "");
      const size = buffer.length;
      const prep = Buffer.alloc(4);
      prep.writeUInt32LE(size, 0);
      await this.cmd(COMMANDS.CMD_PREPARE_DATA, prep);

      let offset = 0;
      while (offset < size) {
        const chunk = buffer.subarray(offset, offset + MAX_CHUNK);
        await this.cmd(COMMANDS.CMD_DATA, chunk);
        offset += chunk.length;
      }
    });
  }

  async setUser(payload: Buffer): Promise<Buffer> {
    return this.executeCmd(COMMANDS.CMD_USER_WRQ, payload);
  }

  async deleteUser(uid: number): Promise<Buffer> {
    const buf = Buffer.alloc(2);
    buf.writeUInt16LE(uid, 0);
    return this.executeCmd(COMMANDS.CMD_DELETE_USER, buf);
  }

  async openDoor(delaySec: number): Promise<Buffer> {
    return this.executeCmd(COMMANDS.CMD_UNLOCK, String(delaySec));
  }

  async getTime(): Promise<Date> {
    const data = await this.executeCmd(COMMANDS.CMD_GET_TIME, "");
    return decodeDeviceTime(data.readUIntLE(8, 4));
  }

  async setTime(date: Date): Promise<Buffer> {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(encodeDeviceTime(date), 0);
    return this.executeCmd(COMMANDS.CMD_SET_TIME, buf);
  }

  /**
   * Subscribes to live attendance events. Resolves once the device has
   * accepted the registration; calling again replaces the callback.
   */
  async getRealTimeLogs(callback: (log: RealTimeLog) => void): Promise<void> {
    if (!this.socket) throw new Error("Socket is not connected");
    this.eventCallback = callback;
    await this.executeCmd(
      COMMANDS.CMD_REG_EVENT,
      REQUEST_DATA.GET_REAL_TIME_EVENT,
    );
  }

  parseUsers(data: Buffer) {
    return parseUsersFromBuffer(data, USER_PACKET_SIZE_TCP, this.ip);
  }

  parseAttendances(data: Buffer) {
    return parseAttendancesFromBuffer(data, RECORD_PACKET_SIZE_TCP, this.ip);
  }
}
