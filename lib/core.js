/**
 * Edit-history core for the AI edits timeline.
 *
 * The module owns content-addressed snapshots, the ordered edit timeline, the
 * "state at point p" plan used by restore, and a bounded line diff for the UI.
 * It deliberately knows nothing about Cordis or the filesystem service; the
 * host plugin supplies bytes and performs the actual writes.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** A file that did not exist at the captured moment. */
export const ABSENT = Object.freeze({ kind: 'absent' });

/**
 * A side that exists but cannot be compared or restored.
 * @param {'oversized'|'binary'|'unreadable'|'not-file'} reason
 * @returns {{kind: 'unavailable', reason: string}}
 */
export function unavailable(reason) {
  return { kind: 'unavailable', reason };
}

/** Whether a captured side is a concrete byte snapshot. */
export function isBytes(side) {
  return side !== undefined && side.kind === 'bytes';
}

/** SHA-256 of one buffer, used for content identity. */
export function hashBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Content-addressed snapshot storage under one history directory. */
export class SnapshotStore {
  /**
   * @param {string} directory - directory that holds object files.
   * @param {number} maxBytes - largest file the timeline captures.
   */
  constructor(directory, maxBytes) {
    this.directory = directory;
    this.maxBytes = maxBytes;
  }

  /**
   * Store bytes once and return their durable reference.
   * @param {Buffer} bytes
   * @param {boolean} binary
   * @returns {Promise<{kind: 'bytes', hash: string, size: number, binary: boolean}>}
   */
  async put(bytes, binary) {
    const hash = hashBytes(bytes);
    await mkdir(this.directory, { recursive: true });
    const file = join(this.directory, hash);
    try {
      await writeFile(file, bytes, { flag: 'wx' });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    return { kind: 'bytes', hash, size: bytes.length, binary: binary === true };
  }

  /**
   * Read one stored snapshot.
   * @param {{kind: 'bytes', hash: string}} ref
   * @param {AbortSignal=} signal
   * @returns {Promise<Buffer>}
   */
  async read(ref, signal) {
    return readFile(join(this.directory, ref.hash), signal === undefined ? undefined : { signal });
  }
}

/** Lines of a text with CRLF normalized and a final newline treated as a terminator. */
export function textLines(text) {
  if (text === null || text === undefined) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  if (normalized === '') return [];
  return normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n');
}

/** Largest line-pair product the exact comparison accepts before degrading. */
const DIFF_CELL_LIMIT = 1_200_000;
/** Context lines around each change in a hunk. */
const DIFF_CONTEXT = 3;

/**
 * Compare two texts line by line and return unified-style hunks.
 * A comparison larger than the cell budget degrades to one whole-file hunk.
 * @param {string|null} beforeText
 * @param {string|null} afterText
 * @returns {{hunks: Array<{oldStart: number, oldLines: number, newStart: number, newLines: number, lines: string[]}>, added: number, deleted: number, coarse: boolean}}
 */
export function diffLines(beforeText, afterText) {
  const a = textLines(beforeText);
  const b = textLines(afterText);
  if (a.length === 0 && b.length === 0) return { hunks: [], added: 0, deleted: 0, coarse: false };

  if (a.length * b.length > DIFF_CELL_LIMIT) return coarseDiff(a, b);

  const width = b.length + 1;
  const dp = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i * width + j] = a[i] === b[j]
        ? dp[(i + 1) * width + j + 1] + 1
        : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }

  /** @type {Array<{type: ' '|'-'|'+', line: string, oldLine: number, newLine: number}>} */
  const ops = [];
  let i = 0;
  let j = 0;
  let oldLine = 1;
  let newLine = 1;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ type: ' ', line: a[i], oldLine, newLine });
      i += 1;
      j += 1;
      oldLine += 1;
      newLine += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      ops.push({ type: '-', line: a[i], oldLine, newLine });
      i += 1;
      oldLine += 1;
    } else {
      ops.push({ type: '+', line: b[j], oldLine, newLine });
      j += 1;
      newLine += 1;
    }
  }
  while (i < a.length) {
    ops.push({ type: '-', line: a[i], oldLine, newLine });
    i += 1;
    oldLine += 1;
  }
  while (j < b.length) {
    ops.push({ type: '+', line: b[j], oldLine, newLine });
    j += 1;
    newLine += 1;
  }

  let added = 0;
  let deleted = 0;
  for (const op of ops) {
    if (op.type === '+') added += 1;
    else if (op.type === '-') deleted += 1;
  }

  const hunks = [];
  let index = 0;
  while (index < ops.length) {
    if (ops[index].type === ' ') {
      index += 1;
      continue;
    }
    const start = Math.max(0, index - DIFF_CONTEXT);
    let end = index;
    while (end < ops.length) {
      if (ops[end].type !== ' ') {
        end += 1;
        continue;
      }
      let runEnd = end;
      while (runEnd < ops.length && ops[runEnd].type === ' ') runEnd += 1;
      if (runEnd < ops.length && runEnd - end <= 2 * DIFF_CONTEXT) {
        end = runEnd;
        continue;
      }
      break;
    }
    const stop = Math.min(ops.length, end + DIFF_CONTEXT);
    const slice = ops.slice(start, stop);
    const first = slice[0];
    let oldCount = 0;
    let newCount = 0;
    for (const op of slice) {
      if (op.type !== '+') oldCount += 1;
      if (op.type !== '-') newCount += 1;
    }
    hunks.push({
      oldStart: oldCount === 0 ? first.oldLine - 1 : first.oldLine,
      oldLines: oldCount,
      newStart: newCount === 0 ? first.newLine - 1 : first.newLine,
      newLines: newCount,
      lines: slice.map((op) => op.type + op.line),
    });
    index = stop;
  }

  return { hunks, added, deleted, coarse: false };
}

/** One hunk that replaces every line, used when the exact comparison is too large. */
function coarseDiff(a, b) {
  return {
    hunks: [{
      oldStart: 1,
      oldLines: a.length,
      newStart: 1,
      newLines: b.length,
      lines: [...a.map((line) => `-${line}`), ...b.map((line) => `+${line}`)],
    }],
    added: b.length,
    deleted: a.length,
    coarse: true,
  };
}

/**
 * One top-level session's edit timeline.
 *
 * Points are counts of applied edits: point 0 is the state before the first
 * captured edit, point `edits.length` is the state after the last one. Edits
 * stay addressable after a restore so the user can step forward again; the
 * first new edit after a restore truncates the future and starts a new branch.
 */
export class History {
  /**
   * @param {{sessionId: string, directory: string, maxFileBytes: number, maxEdits?: number}} options
   */
  constructor({ sessionId, directory, maxFileBytes, maxEdits = 5000 }) {
    this.sessionId = sessionId;
    this.directory = directory;
    this.maxFileBytes = maxFileBytes;
    this.maxEdits = maxEdits;
    this.snapshots = new SnapshotStore(join(directory, 'objects'), maxFileBytes);
    /** @type {Array<Record<string, any>>} */
    this.edits = [];
    /** @type {Map<number, Record<string, any>>} */
    this.byId = new Map();
    this.appliedPoint = 0;
    this.revision = 0;
    this.nextId = 1;
    this.full = false;
    this.chain = Promise.resolve();
  }

  /** Serialize a mutation of this history. */
  enqueue(task) {
    const run = this.chain.then(task);
    this.chain = run.catch(() => {});
    return run;
  }

  /**
   * Append one edit. A new edit after a restore drops the restored-away future.
   * @param {{turn: number, path: string, display: string, tool: string, callId?: string, time: number, agentSessionId: string, before: object, after: object, added: number, deleted: number, binary?: boolean, oversized?: boolean}} entry
   * @returns {Promise<Record<string, any>|null>} the stored edit, or null when the cap is reached.
   */
  async add(entry) {
    return this.enqueue(async () => {
      if (this.appliedPoint < this.edits.length) this.truncate(this.appliedPoint);
      if (this.edits.length >= this.maxEdits) {
        this.full = true;
        return null;
      }
      const edit = {
        id: this.nextId,
        index: this.edits.length,
        turn: entry.turn,
        path: entry.path,
        display: entry.display,
        tool: entry.tool,
        callId: entry.callId ?? null,
        time: entry.time,
        agentSessionId: entry.agentSessionId,
        before: entry.before,
        after: entry.after,
        added: entry.added,
        deleted: entry.deleted,
        binary: entry.binary === true,
        oversized: entry.oversized === true,
      };
      this.nextId += 1;
      this.edits.push(edit);
      this.byId.set(edit.id, edit);
      this.appliedPoint = this.edits.length;
      this.revision += 1;
      return edit;
    });
  }

  /** Drop every edit at and after `point`, reindexing the survivors. */
  truncate(point) {
    const kept = this.edits.slice(0, point);
    for (const edit of this.edits.slice(point)) this.byId.delete(edit.id);
    this.edits = kept;
    kept.forEach((edit, index) => {
      edit.index = index;
    });
    this.appliedPoint = Math.min(this.appliedPoint, kept.length);
  }

  /** Record that the working tree now matches `point`. */
  noteApplied(point) {
    this.appliedPoint = Math.max(0, Math.min(this.edits.length, point));
    this.revision += 1;
  }

  /**
   * The state of every touched file at `point`.
   * @param {number} point
   * @returns {Map<string, object>} absolute path to a snapshot side.
   */
  plan(point) {
    const clamped = Math.max(0, Math.min(this.edits.length, point));
    /** @type {Map<string, Array<Record<string, any>>>} */
    const byPath = new Map();
    for (const edit of this.edits) {
      let list = byPath.get(edit.path);
      if (list === undefined) byPath.set(edit.path, list = []);
      list.push(edit);
    }
    const result = new Map();
    for (const [path, list] of byPath) {
      const applied = list.filter((edit) => edit.index < clamped);
      result.set(path, applied.length > 0 ? applied[applied.length - 1].after : list[0].before);
    }
    return result;
  }

  /** Public timeline for the browser; internal snapshot references stay private. */
  summary() {
    const edits = this.edits.map((edit) => ({
      id: edit.id,
      index: edit.index,
      turn: edit.turn,
      path: edit.path,
      display: edit.display,
      tool: edit.tool,
      time: edit.time,
      agentSessionId: edit.agentSessionId,
      added: edit.added,
      deleted: edit.deleted,
      binary: edit.binary,
      oversized: edit.oversized,
    }));
    /** @type {Map<number, Record<string, any>>} */
    const turns = new Map();
    for (const edit of edits) {
      let turn = turns.get(edit.turn);
      if (turn === undefined) turns.set(edit.turn, turn = {
        turn: edit.turn,
        firstIndex: edit.index,
        lastIndex: edit.index,
        edits: 0,
        files: 0,
        added: 0,
        deleted: 0,
        paths: new Set(),
      });
      turn.lastIndex = edit.index;
      turn.edits += 1;
      turn.paths.add(edit.path);
      turn.added += edit.added;
      turn.deleted += edit.deleted;
    }
    return {
      sessionId: this.sessionId,
      revision: this.revision,
      appliedPoint: this.appliedPoint,
      full: this.full,
      edits,
      turns: [...turns.values()].map((turn) => ({
        turn: turn.turn,
        firstIndex: turn.firstIndex,
        lastIndex: turn.lastIndex,
        edits: turn.edits,
        files: turn.paths.size,
        added: turn.added,
        deleted: turn.deleted,
      })),
    };
  }

  /**
   * A stored edit's before/after comparison.
   * @param {number} id
   * @param {AbortSignal=} signal
   * @returns {Promise<object|undefined>}
   */
  async diff(id, signal) {
    const edit = this.byId.get(id);
    if (edit === undefined) return undefined;
    const compare = async (side) => {
      if (side.kind === 'absent') return null;
      if (side.kind === 'unavailable') return side;
      if (side.binary) return side;
      const bytes = await this.snapshots.read(side, signal);
      return bytes.toString('utf8');
    };
    const base = { id: edit.id, path: edit.path, display: edit.display, turn: edit.turn };
    const [before, after] = await Promise.all([compare(edit.before), compare(edit.after)]);
    for (const side of [before, after]) {
      if (side !== null && typeof side === 'object') {
        return { ...base, kind: side.reason ?? 'binary', before: null, after: null, hunks: [], added: 0, deleted: 0 };
      }
    }
    const result = diffLines(before, after);
    return {
      ...base,
      kind: 'text',
      existsBefore: before !== null,
      existsAfter: after !== null,
      hunks: result.hunks,
      added: result.added,
      deleted: result.deleted,
      coarse: result.coarse,
    };
  }

  /** Remove this history's snapshot directory. */
  async dispose() {
    await this.chain.catch(() => {});
    await rm(this.directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
}
