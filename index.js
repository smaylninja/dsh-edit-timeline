/**
 * Host half of the AI edits timeline.
 *
 * Captures the bytes of every file an agent tool is about to mutate, reads the
 * file again when the tool settles, and keeps an ordered, restorable timeline
 * per top-level Session. The browser half reads and rewrites through three
 * authenticated routes registered on the Connection fetch bridge.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { ABSENT, History, diffLines, hashBytes, unavailable } from './lib/core.js';

/** Stable Loader identity. */
export const name = 'ai-edits';

/** Services the recorder and its routes need. */
export const inject = ['fs', 'connection'];

/** Authenticated timeline read. */
const LIST_PATH = '/api/ai-edits.list';
/** Authenticated single-edit comparison. */
const DIFF_PATH = '/api/ai-edits.diff';
/** Authenticated restore to a timeline point. */
const RESTORE_PATH = '/api/ai-edits.restore';

/** Files at or above this size are listed but not captured. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Timeline length cap per top-level Session. */
const MAX_EDITS = 5000;

/** Slash-separated relative form when the path is inside the base directory. */
function relativeOrAbsolute(base, absolute) {
  if (typeof base !== 'string' || base === '') return absolute;
  const rel = relative(base, absolute);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return absolute;
  return rel.split(sep).join('/');
}

/** A filesystem stat that a missing target answers with undefined. */
async function statOrMissing(fs, target, signal) {
  try {
    return await fs.stat(target, signal);
  } catch (error) {
    if (error?.code === 'FS_NOT_FOUND' || error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Capture one side of an edit with the byte cap and binary probe.
 * @param {*} fs - filesystem service.
 * @param {*} target - resolved target.
 * @param {AbortSignal} signal
 * @returns {Promise<object>} bytes, absent, or unavailable side.
 */
async function captureSide(fs, target, signal) {
  let info;
  try {
    info = await statOrMissing(fs, target, signal);
  } catch {
    return unavailable('unreadable');
  }
  if (info === undefined) return ABSENT;
  if (info.type !== 'file') return unavailable('not-file');
  if (typeof info.size === 'number' && info.size > MAX_FILE_BYTES) return unavailable('oversized');
  try {
    const bytes = Buffer.from(await fs.readBytes(target, signal, MAX_FILE_BYTES + 1));
    if (bytes.length > MAX_FILE_BYTES) return unavailable('oversized');
    return { kind: 'bytes', bytes, binary: bytes.includes(0) };
  } catch (error) {
    if (error?.code === 'FS_NOT_FOUND' || error?.code === 'ENOENT') return ABSENT;
    if (error?.code === 'FS_TOO_LARGE') return unavailable('oversized');
    return unavailable('unreadable');
  }
}

/** Content identity comparison between an ephemeral or stored side and a stored one. */
function sameSide(left, right) {
  if (left === undefined || right === undefined) return false;
  if (left.kind !== right.kind) return false;
  if (left.kind === 'absent') return true;
  if (left.kind === 'unavailable') return left.reason === right.reason;
  const hashOf = (side) => side.hash ?? (side.bytes === undefined ? undefined : hashBytes(side.bytes));
  const leftHash = hashOf(left);
  return leftHash !== undefined && leftHash === hashOf(right);
}

/** Convert an ephemeral side into a durable snapshot reference. */
async function storeSide(history, side) {
  if (side.kind === 'bytes') return history.snapshots.put(side.bytes, side.binary);
  return side;
}

/**
 * Build the plugin.
 * @param {*} ctx - host context with fs and connection.
 */
export function apply(ctx) {
  const lifetime = new AbortController();
  /** @type {Map<string, any>} top-level Session id to its History. */
  const histories = new Map();
  /** @type {Map<string, Promise<any>>} in-flight history construction. */
  const historyPromises = new Map();
  /** @type {Map<string, any>} every known Session id to its Session object. */
  const sessions = new Map();
  /** @type {Map<string, string>} Session id to the top-level ancestor id. */
  const roots = new Map();
  /** @type {Map<string, number>} Session id to the turn currently running. */
  const turns = new Map();
  /** @type {Map<string, number>} Tool call id to the turn that issued it. */
  const callTurns = new Map();
  /** @type {WeakMap<object, Map<string, object>>} tool execution to pending captures. */
  const pending = new WeakMap();
  /** @type {string|undefined} */
  let scratch;

  const scratchDir = async () => {
    scratch ??= await mkdtemp(join(tmpdir(), 'dsh-ai-edits-'));
    return scratch;
  };

  /** Index a Session and resolve its top-level ancestor. */
  const indexSession = (session) => {
    if (session === undefined || session === null) return;
    sessions.set(session.id, session);
    let current = session;
    const seen = new Set([current.id]);
    while (typeof current.header?.parentSession === 'string') {
      const parent = sessions.get(current.header.parentSession);
      if (parent === undefined || seen.has(parent.id)) break;
      seen.add(parent.id);
      current = parent;
    }
    roots.set(session.id, current.id);
    if (!turns.has(session.id)) {
      let events;
      try {
        events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : session.events;
      } catch {
        events = undefined;
      }
      if (Array.isArray(events)) {
        for (let index = events.length - 1; index >= 0; index -= 1) {
          const event = events[index];
          if (event?.type === 'turn/start') {
            turns.set(session.id, event.data.turn);
            break;
          }
        }
      }
    }
    return current;
  };

  const rootOf = (session) => {
    const known = roots.get(session.id);
    if (known !== undefined) {
      const root = sessions.get(known);
      if (root !== undefined) return root;
    }
    return indexSession(session);
  };

  const historyFor = (root) => {
    const existing = histories.get(root.id);
    if (existing !== undefined) return Promise.resolve(existing);
    const inflight = historyPromises.get(root.id);
    if (inflight !== undefined) return inflight;
    const created = scratchDir().then((directory) => {
      const history = new History({
        sessionId: root.id,
        directory: join(directory, root.id.replace(/[^A-Za-z0-9._-]+/g, '_')),
        maxFileBytes: MAX_FILE_BYTES,
        maxEdits: MAX_EDITS,
      });
      histories.set(root.id, history);
      return history;
    });
    historyPromises.set(root.id, created);
    return created;
  };

  const displayOf = (root, absolute) => relativeOrAbsolute(root.header?.cwd, absolute);

  /** Read one file's current bytes for conflict checking and restore. */
  const currentSide = async (absolute, signal) => {
    let target;
    try {
      target = await ctx.fs.resolve(absolute, { signal });
    } catch (error) {
      if (error?.code === 'FS_NOT_FOUND') return { side: ABSENT };
      throw error;
    }
    return { target, side: await captureSide(ctx.fs, target, signal) };
  };

  /**
   * Record the pre-mutation bytes of one target for one tool execution.
   * @param {*} target - resolved target.
   * @param {*} actor - tool execution.
   */
  const captureBeforeUnsafe = async (target, actor) => {
    const session = actor?.agent?.session;
    if (session === undefined || session === null) return;
    const root = rootOf(session);
    const history = await historyFor(root);
    if (history.full) return;
    let absolute;
    try {
      absolute = ctx.fs.processPath(target);
    } catch {
      return;
    }
    if (typeof absolute !== 'string' || absolute === '') return;
    let map = pending.get(actor);
    if (map === undefined) pending.set(actor, map = new Map());
    if (map.has(absolute)) return;
    const before = await captureSide(ctx.fs, target, lifetime.signal);
    map.set(absolute, {
      target,
      path: absolute,
      display: displayOf(root, absolute),
      before,
      turn: turns.get(root.id) ?? callTurns.get(actor.callId) ?? 0,
      tool: actor.name ?? 'tool',
      callId: actor.callId,
      time: Date.now(),
      agentSessionId: session.id,
    });
  };

  /** A capture failure must never block the agent's mutation. */
  const captureBefore = async (target, actor) => {
    try {
      await captureBeforeUnsafe(target, actor);
    } catch (error) {
      if (!lifetime.signal.aborted) ctx.logger.warn(`ai-edits: capture failed: ${String(error)}`);
    }
  };

  /** Close every pending capture of one settled tool execution. */
  const finalizeUnsafe = async (exec) => {
    const map = pending.get(exec);
    if (map === undefined) return;
    pending.delete(exec);
    const session = exec?.agent?.session;
    if (session === undefined || session === null) return;
    const root = rootOf(session);
    const history = await historyFor(root);
    for (const entry of map.values()) {
      if (history.full) break;
      const after = await captureSide(ctx.fs, entry.target, lifetime.signal);
      if (entry.before.kind === 'bytes' && after.kind === 'bytes' && sameSide(entry.before, after)) continue;
      if (entry.before.kind === 'absent' && after.kind === 'absent') continue;
      const binary = entry.before.binary === true || after.binary === true;
      const oversized = entry.before.kind === 'unavailable' || after.kind === 'unavailable';
      const beforeRef = await storeSide(history, entry.before);
      const afterRef = await storeSide(history, after);
      let added = 0;
      let deleted = 0;
      if (!binary && !oversized) {
        const beforeText = entry.before.kind === 'bytes' ? entry.before.bytes.toString('utf8') : null;
        const afterText = after.kind === 'bytes' ? after.bytes.toString('utf8') : null;
        const result = diffLines(beforeText, afterText);
        added = result.added;
        deleted = result.deleted;
      }
      await history.add({
        turn: entry.turn,
        path: entry.path,
        display: entry.display,
        tool: entry.tool,
        callId: entry.callId,
        time: entry.time,
        agentSessionId: entry.agentSessionId,
        before: beforeRef,
        after: afterRef,
        added,
        deleted,
        binary,
        oversized,
      });
    }
  };

  /** A failed capture must never fail the tool result that triggered it. */
  const finalize = async (exec) => {
    try {
      await finalizeUnsafe(exec);
    } catch (error) {
      if (!lifetime.signal.aborted) ctx.logger.warn(`ai-edits: edit record failed: ${String(error)}`);
    }
  };

  // --- Session lifecycle -------------------------------------------------

  ctx.on('session/created', (session) => {
    indexSession(session);
  });

  ctx.on('session/event', (session, event) => {
    indexSession(session);
    if (event.type === 'turn/start') {
      turns.set(session.id, event.data.turn);
    } else if (event.type === 'tool/call') {
      callTurns.set(event.data.callId, event.data.turn);
    } else if (event.type === 'tool/result') {
      callTurns.delete(event.data.message?.source?.callId ?? event.data.callId);
    }
  });

  ctx.on('session/disposed', async (session) => {
    sessions.delete(session.id);
    roots.delete(session.id);
    turns.delete(session.id);
    const history = histories.get(session.id);
    if (history === undefined) return;
    histories.delete(session.id);
    historyPromises.delete(session.id);
    try {
      await history.dispose();
    } catch (error) {
      ctx.logger.warn(`ai-edits: could not remove snapshots: ${String(error)}`);
    }
  });

  // --- Capture ------------------------------------------------------------

  ctx.on('fs/write-intent', async (target, actor, next) => {
    const intent = await next();
    await captureBefore(target, actor);
    return intent;
  }, { prepend: true });

  ctx.on('fs/edit-intent', async (target, actor, next) => {
    const intent = await next();
    await captureBefore(target, actor);
    return intent;
  }, { prepend: true });

  ctx.on('fs/delete-intent', async (target, actor, next) => {
    const intent = await next();
    await captureBefore(target, actor);
    return intent;
  }, { prepend: true });

  ctx.on('tools/post-execute', async (exec, _result, next) => {
    let decision;
    try {
      decision = await next();
    } finally {
      await finalize(exec);
    }
    return decision;
  });

  // --- Routes -------------------------------------------------------------

  /** Resolve the History addressed by a browser request. */
  const historyOf = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined;
    const session = sessions.get(sessionId);
    if (session === undefined) return undefined;
    const root = rootOf(session);
    return histories.get(root.id);
  };

  const listHandler = (request) => {
    const sessionId = new URL(request.url).searchParams.get('sessionId');
    if (sessionId === null || sessionId === '') {
      return new Response('Invalid session.', { status: 400 });
    }
    const history = historyOf(sessionId);
    const body = history === undefined
      ? { sessionId, revision: 0, appliedPoint: 0, full: false, edits: [], turns: [] }
      : history.summary();
    return Response.json(body, { headers: { 'cache-control': 'no-store' } });
  };

  const diffHandler = async (request) => {
    const query = new URL(request.url).searchParams;
    const sessionId = query.get('sessionId');
    const id = Number(query.get('id'));
    if (sessionId === null || sessionId === '' || !Number.isSafeInteger(id) || id <= 0) {
      return new Response('Invalid edit coordinates.', { status: 400 });
    }
    const history = historyOf(sessionId);
    if (history === undefined) return new Response('Edit history unavailable.', { status: 404 });
    try {
      const diff = await history.diff(id, request.signal);
      if (diff === undefined) return new Response('Edit unavailable.', { status: 404 });
      return Response.json(diff, { headers: { 'cache-control': 'no-store' } });
    } catch (error) {
      request.signal.throwIfAborted();
      ctx.logger.warn(`ai-edits: diff failed: ${String(error)}`);
      return new Response('Edit comparison unavailable.', { status: 500 });
    }
  };

  /**
   * Restore every touched file to its state at `to`, but only when the current
   * working tree still matches the state at `from` (unless forced).
   */
  const restoreHandler = async (request) => {
    let body;
    try {
      body = await request.json();
    } catch {
      return new Response('Invalid request body.', { status: 400 });
    }
    const sessionId = body?.sessionId;
    const from = body?.from;
    const to = body?.to;
    const force = body?.force === true;
    if (typeof sessionId !== 'string' || sessionId === ''
      || !Number.isSafeInteger(from) || !Number.isSafeInteger(to)
      || from < 0 || to < 0) {
      return new Response('Invalid restore request.', { status: 400 });
    }
    const history = historyOf(sessionId);
    if (history === undefined) return Response.json({ ok: true, appliedPoint: 0, restored: [], conflicts: [], errors: [] });
    if (from > history.edits.length || to > history.edits.length) {
      return new Response('Restore point out of range.', { status: 400 });
    }
    const viewed = sessions.get(sessionId);
    let sandboxPolicy;
    try {
      sandboxPolicy = ctx.get('sandboxPolicy')?.resolve(viewed === undefined ? {} : { session: viewed });
    } catch {
      sandboxPolicy = undefined;
    }
    const expected = history.plan(from);
    const target = history.plan(to);
    const conflicts = [];
    /** @type {Map<string, {target?: any, side: object}>} */
    const current = new Map();
    for (const [path, wanted] of expected) {
      let side;
      try {
        const read = await currentSide(path, request.signal);
        side = read.side;
      } catch (error) {
        request.signal.throwIfAborted();
        conflicts.push({ path, display: displayOf(sessions.get(history.sessionId) ?? { header: {} }, path), reason: 'unreadable' });
        continue;
      }
      current.set(path, side);
      if (!force && !sameSide(wanted, side)) {
        conflicts.push({
          path,
          display: displayOf(sessions.get(history.sessionId) ?? { header: {} }, path),
          reason: wanted.kind === 'unavailable' ? wanted.reason : side.kind === 'unavailable' ? side.reason : 'changed',
        });
      }
    }
    if (conflicts.length > 0 && !force) {
      return Response.json({ ok: false, appliedPoint: history.appliedPoint, restored: [], conflicts, errors: [] }, {
        status: 409,
        headers: { 'cache-control': 'no-store' },
      });
    }

    const restored = [];
    const errors = [];
    for (const [path, wanted] of target) {
      try {
        const read = current.get(path) ?? (await currentSide(path, request.signal)).side;
        let targetRef;
        try {
          targetRef = await ctx.fs.resolve(path, { signal: request.signal });
        } catch (error) {
          if (wanted.kind !== 'absent') throw error;
        }
        if (wanted.kind === 'unavailable') {
          errors.push({ path, reason: wanted.reason });
          continue;
        }
        if (wanted.kind === 'absent') {
          if (read.kind === 'absent' || targetRef === undefined) {
            restored.push({ path, action: 'unchanged' });
            continue;
          }
          await ctx.fs.deleteFile(targetRef, undefined, request.signal, sandboxPolicy);
          restored.push({ path, action: 'delete' });
          continue;
        }
        if (wanted.binary) {
          errors.push({ path, reason: 'binary' });
          continue;
        }
        if (sameSide(wanted, read)) {
          restored.push({ path, action: 'unchanged' });
          continue;
        }
        const bytes = await history.snapshots.read(wanted, request.signal);
        await ctx.fs.writeText(targetRef, bytes.toString('utf8'), undefined, request.signal, sandboxPolicy);
        restored.push({ path, action: 'write' });
      } catch (error) {
        request.signal.throwIfAborted();
        errors.push({ path, reason: error?.code ?? 'write-failed' });
      }
    }
    if (errors.length === 0) history.noteApplied(to);
    return Response.json({
      ok: errors.length === 0,
      appliedPoint: history.appliedPoint,
      restored,
      conflicts: force ? conflicts : [],
      errors,
    }, { headers: { 'cache-control': 'no-store' } });
  };

  ctx.connection.fetch.register({
    path: LIST_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: (request) => Promise.resolve(listHandler(request)),
  });
  ctx.connection.fetch.register({
    path: DIFF_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: diffHandler,
  });
  ctx.connection.fetch.register({
    path: RESTORE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: restoreHandler,
  });

  ctx.effect(() => () => {
    lifetime.abort();
    const tasks = [];
    for (const history of histories.values()) tasks.push(history.dispose().catch(() => {}));
    histories.clear();
    historyPromises.clear();
    if (scratch !== undefined) {
      tasks.push(rm(scratch, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }).catch(() => {}));
    }
    void Promise.allSettled(tasks);
  });
}
