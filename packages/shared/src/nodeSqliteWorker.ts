// oxlint-disable effecttsgo/global-timers -- startup/stop deadlines belong to the worker's own lifecycle.
/** One serialized `node:sqlite` connection on a worker thread. The worker
 * runs statements synchronously, so ordering and whole transactions hold;
 * the main thread only pays message passing. `T3CODE_SQLITE_WORKER=off`
 * restores the in-thread path. */
import * as NodeWorkerThreads from "node:worker_threads";

export const SQLITE_WORKER_ENV = "T3CODE_SQLITE_WORKER";
export const SQLITE_WORKER_STARTUP_TIMEOUT_MS = 10_000;
export const SQLITE_WORKER_CLOSE_TIMEOUT_MS = 5_000;

/** `off` (and the usual off words) keeps every statement on the calling thread. */
export const sqliteWorkerEnabled = (value: string | undefined): boolean =>
  !["off", "0", "false", "no", "disabled"].includes(value?.trim().toLowerCase() ?? "");

export const SQLITE_SLOW_COMMIT_MS = 500;

/**
 * Int32 slots the checkpoint worker writes and the writer reads with `Atomics`,
 * so a COMMIT learns about the WAL and a running checkpoint without a query or
 * a file read: frames in the WAL at the checkpointer's last look (-1 when none
 * is looking), 1 while it checkpoints, and checkpoints started so far.
 */
export const SQLITE_WAL_PROBE_FRAMES = 0;
export const SQLITE_WAL_PROBE_RUNNING = 1;
export const SQLITE_WAL_PROBE_STARTED = 2;

export const createSqliteWalProbe = (): SharedArrayBuffer => {
  const probe = new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT);
  new Int32Array(probe)[SQLITE_WAL_PROBE_FRAMES] = -1;
  return probe;
};

/** Linux pressure stall averages over the last 10 s; null elsewhere. */
export interface SqlitePressure {
  readonly someAvg10?: number;
  readonly fullAvg10?: number;
}

export interface SqliteSlowCommit {
  readonly durationMs: number;
  /** The COMMIT itself threw. */
  readonly failed: boolean;
  /** From the checkpoint worker's last look, up to a second old. */
  readonly walFramesBefore: number | null;
  readonly walFramesAfter: number | null;
  readonly walFramesBackfilled: number | null;
  /** The checkpoint worker was checkpointing at some point during the COMMIT. */
  readonly checkpointRunning: boolean | null;
  readonly ioPressure: SqlitePressure | null;
  readonly memoryPressure: SqlitePressure | null;
}

export interface SqliteWorkerConnectOptions {
  readonly filename: string;
  readonly readonly: boolean;
  readonly allowExtension: boolean;
  readonly prepareCacheSize: number;
  readonly prepareCacheTtlMs: number;
  /** From `createSqliteWalProbe`, shared with the checkpoint worker. */
  readonly walProbe?: SharedArrayBuffer | undefined;
  /** A COMMIT at least this long is reported. Default `SQLITE_SLOW_COMMIT_MS`. */
  readonly slowCommitMs?: number | undefined;
  readonly onSlowCommit?: ((report: SqliteSlowCommit) => void) | undefined;
}

/** `rows` = object rows, `values` = positional arrays, `raw` = the statement result. */
export type SqliteWorkerMode = "rows" | "values" | "raw";

export interface SqliteWorkerExecuteRequest {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
  readonly mode: SqliteWorkerMode;
  readonly safeIntegers: boolean;
  readonly unprepared: boolean;
}

export interface SqliteWorkerFailurePayload {
  readonly operation: string;
  readonly message: string;
  readonly code?: string | number | undefined;
  readonly errcode?: number | undefined;
  readonly errstr?: string | undefined;
  readonly stack?: string | undefined;
}

/** A worker problem, carrying the SQLite error fields the classifier needs. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- thrown across a Promise boundary from a worker message, never in an Effect failure channel.
export class SqliteWorkerFailure extends Error {
  readonly payload: SqliteWorkerFailurePayload;

  constructor(payload: SqliteWorkerFailurePayload) {
    super(payload.message);
    this.name = "SqliteWorkerFailure";
    this.payload = payload;
  }
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  abandoned: boolean;
}

type WorkerMessage =
  | { readonly type: "ready" }
  | { readonly type: "result"; readonly id: number; readonly rows: unknown }
  | { readonly type: "closed"; readonly id: number }
  | { readonly type: "slow-commit"; readonly report: SqliteSlowCommit }
  | {
      readonly type: "failed";
      readonly id?: number | undefined;
      readonly operation: string;
      readonly error: SqliteWorkerFailurePayload;
    };

// Inline CommonJS source: it works in a bundled server, a test runner and a
// plain checkout without a second build artifact (same form as the checkpoint
// worker). It never writes application rows itself; it only runs what it is
// asked to run.
const SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { readFileSync } = require('node:fs');

const capacity = Math.max(1, Number(workerData.prepareCacheSize) || 200);
const ttlMs = Math.max(0, Number(workerData.prepareCacheTtlMs) || 0);
const statements = new Map();
const readerCache = new WeakMap();
let db;
let closed = false;

function failure(operation, error) {
  return {
    operation,
    message: String((error && error.message) || error),
    code: error && error.code,
    errcode: error && error.errcode,
    errstr: error && error.errstr,
    stack: error && error.stack,
  };
}

function post(message) {
  if (closed && message.type !== 'closed' && message.type !== 'failed') return;
  parentPort.postMessage(message);
}

// LRU with the same capacity/TTL as the old Effect cache. A failed prepare is
// never stored, so a missing schema or a lock does not stick.
function prepare(sql) {
  const now = Date.now();
  const cached = statements.get(sql);
  if (cached) {
    statements.delete(sql);
    if (now - cached.usedAt < ttlMs) {
      cached.usedAt = now;
      statements.set(sql, cached);
      return cached.statement;
    }
  }
  const statement = db.prepare(sql);
  if (statements.size >= capacity) {
    const oldest = statements.keys().next().value;
    statements.delete(oldest);
  }
  statements.set(sql, { statement, usedAt: now });
  return statement;
}

function hasRows(statement) {
  const cached = readerCache.get(statement);
  if (cached !== undefined) return cached;
  // hbots hold sqlite-writer-worker: incremental_vacuum yields one zero-column row per freed
  // page, and DatabaseStorage counts them (as upstream's in-thread client returns them).
  const value =
    statement.columns().length > 0 ||
    /^\s*PRAGMA\s+incremental_vacuum\s*\(\s*[1-9]\d{0,3}\s*\)/i.test(statement.sourceSQL);
  readerCache.set(statement, value);
  return value;
}

const probe = workerData.walProbe ? new Int32Array(workerData.walProbe) : null;
const slowCommitMs = workerData.slowCommitMs;
const COMMIT = /^\s*(?:COMMIT|END)\b/i;
// SQLite before 3.51 reads an unknown checkpoint mode as PASSIVE, which would checkpoint here.
const [major, minor] = process.versions.sqlite.split('.').map(Number);
const canCountFrames = major > 3 || (major === 3 && minor >= 51);

function pressure(resource) {
  try {
    const averages = {};
    const text = readFileSync('/proc/pressure/' + resource, 'utf8');
    for (const [, kind, value] of text.matchAll(/^(some|full) avg10=([0-9.]+)/gm)) {
      averages[kind + 'Avg10'] = Number(value);
    }
    return averages;
  } catch {
    return null;
  }
}

function walFrames() {
  if (!canCountFrames) return null;
  try {
    const row = db.prepare('PRAGMA wal_checkpoint(NOOP)').get();
    return row.log < 0 ? null : row;
  } catch {
    return null;
  }
}

// Reads only shared memory, so every COMMIT can afford it.
function probeState() {
  if (probe === null) return null;
  return {
    frames: Atomics.load(probe, 0),
    running: Atomics.load(probe, 1),
    started: Atomics.load(probe, 2),
  };
}

// The slow path: only here does a COMMIT cost a query and two file reads.
function reportSlowCommit(durationMs, before, failed) {
  const after = probeState();
  const wal = walFrames();
  post({
    type: 'slow-commit',
    report: {
      durationMs: Math.round(durationMs),
      failed,
      walFramesBefore: before === null || before.frames < 0 ? null : before.frames,
      walFramesAfter: wal === null ? null : Number(wal.log),
      walFramesBackfilled: wal === null ? null : Number(wal.checkpointed),
      checkpointRunning:
        before === null
          ? null
          : before.running === 1 || after.running === 1 || after.started !== before.started,
      ioPressure: pressure('io'),
      memoryPressure: pressure('memory'),
    },
  });
}

function execute(message) {
  const commit = COMMIT.test(message.sql);
  const before = commit ? probeState() : null;
  const startedAt = performance.now();
  const finish = (failed) => {
    if (!commit) return;
    const durationMs = performance.now() - startedAt;
    if (durationMs >= slowCommitMs) reportSlowCommit(durationMs, before, failed);
  };
  let statement;
  try {
    statement = message.unprepared ? db.prepare(message.sql) : prepare(message.sql);
  } catch (error) {
    post({ type: 'failed', id: message.id, operation: 'prepare', error: failure('prepare', error) });
    return;
  }
  try {
    statement.setReadBigInts(Boolean(message.safeIntegers));
    let rows;
    if (hasRows(statement)) {
      if (message.mode === 'values') {
        statement.setReturnArrays(true);
        try {
          rows = statement.all(...message.params);
        } finally {
          statement.setReturnArrays(false);
        }
      } else {
        rows = statement.all(...message.params);
      }
    } else {
      // hbots hold wf-int64: run() reports the connection's last insert rowid even for BEGIN;
      // one above 2^53 throws on conversion after the statement took effect, so read it as BigInt.
      if (message.mode !== 'raw') statement.setReadBigInts(true);
      const result = statement.run(...message.params);
      rows = message.mode === 'raw' ? result : [];
    }
    post({ type: 'result', id: message.id, rows, durationMs: performance.now() - startedAt });
    finish(false);
  } catch (error) {
    post({ type: 'failed', id: message.id, operation: 'execute', error: failure('execute', error) });
    finish(true);
  }
}

try {
  db = new DatabaseSync(workerData.filename, {
    readOnly: Boolean(workerData.readOnly),
    allowExtension: Boolean(workerData.allowExtension),
  });
} catch (error) {
  parentPort.postMessage({ type: 'failed', operation: 'open', error: failure('open', error) });
  process.exit(0);
}

parentPort.on('message', (message) => {
  if (message.op === 'execute') {
    execute(message);
    return;
  }
  if (message.op === 'close') {
    if (closed) {
      post({ type: 'closed', id: message.id });
      return;
    }
    closed = true;
    try {
      db.close();
    } catch (error) {
      parentPort.postMessage({ type: 'failed', id: message.id, operation: 'close', error: failure('close', error) });
      parentPort.close();
      return;
    }
    parentPort.postMessage({ type: 'closed', id: message.id });
    parentPort.close();
  }
});

parentPort.postMessage({ type: 'ready' });
`;

/**
 * One worker and one connection, strictly FIFO. `send` never queues behind an
 * Effect fiber: the worker's own message queue is the queue, so a caller that
 * is interrupted cannot let a later statement overtake one already running.
 */
export class SqliteWorkerClient {
  private readonly pending = new Map<number, Pending>();
  private readonly readyPromise: Promise<void>;
  private readyResolve: (() => void) | undefined;
  private readyReject: ((error: unknown) => void) | undefined;
  private nextId = 1;
  private state: "starting" | "ready" | "closing" | "closed" | "failed" = "starting";
  private failure: SqliteWorkerFailure | undefined;
  private readonly closeWaiters: Array<() => void> = [];
  private readonly worker: NodeWorkerThreads.Worker;
  private readonly onSlowCommit: SqliteWorkerConnectOptions["onSlowCommit"];

  private constructor(
    worker: NodeWorkerThreads.Worker,
    onSlowCommit: SqliteWorkerConnectOptions["onSlowCommit"],
  ) {
    this.worker = worker;
    this.onSlowCommit = onSlowCommit;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    worker.on("message", (message: WorkerMessage) => this.onMessage(message));
    worker.on("error", (error: Error) =>
      this.fail(
        new SqliteWorkerFailure({
          operation: "worker",
          message: `SQLite worker failed: ${error.message}`,
          stack: error.stack,
        }),
      ),
    );
    worker.on("exit", (code) => {
      if (this.state !== "closed" && this.state !== "closing") {
        this.fail(
          new SqliteWorkerFailure({
            operation: "worker",
            message: `SQLite worker exited (${code})${this.failure ? "" : " unexpectedly"}`,
          }),
        );
      }
    });
    // A forgotten worker must not hold the process open while it shuts down.
    worker.unref();
  }

  static async start(options: SqliteWorkerConnectOptions): Promise<SqliteWorkerClient> {
    const worker = new NodeWorkerThreads.Worker(SOURCE, {
      eval: true,
      workerData: {
        filename: options.filename,
        readOnly: options.readonly,
        allowExtension: options.allowExtension,
        prepareCacheSize: options.prepareCacheSize,
        prepareCacheTtlMs: options.prepareCacheTtlMs,
        walProbe: options.walProbe,
        slowCommitMs: options.slowCommitMs ?? SQLITE_SLOW_COMMIT_MS,
      },
    });
    const client = new SqliteWorkerClient(worker, options.onSlowCommit);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.readyPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new SqliteWorkerFailure({
                  operation: "open",
                  message: `SQLite worker did not start within ${SQLITE_WORKER_STARTUP_TIMEOUT_MS} ms`,
                }),
              ),
            SQLITE_WORKER_STARTUP_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
      return client;
    } catch (error) {
      client.dispose();
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Queue one statement. The returned id lets an interrupted caller stop waiting. */
  send(request: SqliteWorkerExecuteRequest): {
    readonly id: number;
    readonly promise: Promise<unknown>;
  } {
    if (this.state !== "ready") {
      return {
        id: -1,
        promise: Promise.reject(
          this.failure ??
            new SqliteWorkerFailure({
              operation: "worker",
              message: `SQLite worker is ${this.state}`,
            }),
        ),
      };
    }
    const id = this.nextId++;
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, abandoned: false });
    });
    try {
      // Worker ports have no browser target origin.
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      this.worker.postMessage({ id, op: "execute", ...request });
    } catch (error) {
      this.pending.delete(id);
      return {
        id,
        promise: Promise.reject(
          error instanceof Error
            ? new SqliteWorkerFailure({
                operation: "worker",
                message: error.message,
                stack: error.stack,
              })
            : error,
        ),
      };
    }
    return { id, promise };
  }

  /**
   * Stop waiting for a response. The worker still runs the statement, and a
   * failure it reports later stays with this request instead of being mistaken
   * for a dead worker.
   */
  abandon(id: number): void {
    const pending = this.pending.get(id);
    if (pending !== undefined) pending.abandoned = true;
  }

  /** Close the connection after every request already queued. */
  close(): Promise<void> {
    if (this.state === "closed" || this.state === "failed") {
      this.state = "closed";
      return Promise.resolve();
    }
    if (this.state === "closing") {
      return new Promise<void>((resolve) => this.closeWaiters.push(resolve));
    }
    this.state = "closing";
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.state = error === undefined ? "closed" : "failed";
        for (const waiter of this.closeWaiters.splice(0)) waiter();
        if (error === undefined) resolve();
        else reject(error);
      };
      const timer = setTimeout(() => {
        this.worker.terminate().catch(() => undefined);
        finish();
      }, SQLITE_WORKER_CLOSE_TIMEOUT_MS);
      timer.unref?.();
      const id = this.nextId++;
      this.pending.set(id, {
        resolve: () => finish(),
        reject: (error) => finish(error),
        abandoned: false,
      });
      try {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
        this.worker.postMessage({ id, op: "close" });
      } catch {
        finish();
      }
    });
  }

  /** Hard stop, used only when startup itself fails. */
  dispose(): void {
    this.fail(new SqliteWorkerFailure({ operation: "worker", message: "SQLite worker disposed" }));
    this.state = "closed";
    this.worker.terminate().catch(() => undefined);
  }

  private onMessage(message: WorkerMessage): void {
    if (message.type === "ready") {
      if (this.state === "starting") {
        this.state = "ready";
        this.readyResolve?.();
      }
      return;
    }
    if (message.type === "slow-commit") {
      this.onSlowCommit?.(message.report);
      return;
    }
    if (message.type === "result") {
      const pending = this.pending.get(message.id);
      if (pending !== undefined) {
        this.pending.delete(message.id);
        if (!pending.abandoned) pending.resolve(message.rows);
      }
      return;
    }
    if (message.type === "closed") {
      const pending = this.pending.get(message.id);
      if (pending !== undefined) {
        this.pending.delete(message.id);
        if (!pending.abandoned) pending.resolve(undefined);
      }
      return;
    }
    const failure = new SqliteWorkerFailure(message.error);
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (pending !== undefined) {
        this.pending.delete(message.id);
        // A statement that failed after its caller stopped waiting says
        // nothing about the worker itself.
        if (!pending.abandoned) pending.reject(failure);
        return;
      }
    }
    this.fail(failure);
  }

  private fail(error: SqliteWorkerFailure): void {
    if (this.state === "failed" || this.state === "closed") return;
    this.state = "failed";
    this.failure = error;
    this.readyReject?.(error);
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) entry.reject(error);
    for (const waiter of this.closeWaiters.splice(0)) waiter();
  }
}
