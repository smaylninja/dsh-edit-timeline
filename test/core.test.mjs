import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { History, diffLines, hashBytes } from '../lib/core.js';
import { apply } from '../index.js';

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'dsh-ai-edits-test-'));
}

test('diffLines reports replacements and additions', () => {
  const result = diffLines('one\ntwo\nthree\n', 'one\nTWO\nthree\nfour\n');
  assert.equal(result.added, 2);
  assert.equal(result.deleted, 1);
  assert.equal(result.coarse, false);
  assert.equal(result.hunks.length, 1);
  const body = result.hunks[0].lines.join('\n');
  assert.match(body, /-two/);
  assert.match(body, /\+TWO/);
  assert.match(body, /\+four/);
});

test('History plans each timeline point and truncates a restored future', async () => {
  const dir = await tempDir();
  try {
    const history = new History({ sessionId: 's', directory: dir, maxFileBytes: 1024 });
    const put = async (text) => history.snapshots.put(Buffer.from(text), false);
    const absent = { kind: 'absent' };
    const one = await put('one\n');
    const two = await put('one\ntwo\n');
    const old = await put('old\n');
    const next = await put('new\n');

    await history.add({
      turn: 1, path: 'A', display: 'A', tool: 'write', time: 1, agentSessionId: 's',
      before: absent, after: one, added: 1, deleted: 0,
    });
    await history.add({
      turn: 1, path: 'A', display: 'A', tool: 'edit', time: 2, agentSessionId: 's',
      before: one, after: two, added: 1, deleted: 0,
    });
    await history.add({
      turn: 2, path: 'B', display: 'B', tool: 'write', time: 3, agentSessionId: 's',
      before: old, after: next, added: 1, deleted: 1,
    });

    assert.equal(history.summary().edits.length, 3);
    assert.equal(history.plan(0).get('A').kind, 'absent');
    assert.equal(await history.snapshots.read(history.plan(0).get('B'), undefined).then(String), 'old\n');
    assert.equal(await history.snapshots.read(history.plan(1).get('A'), undefined).then(String), 'one\n');
    assert.equal(await history.snapshots.read(history.plan(3).get('A'), undefined).then(String), 'one\ntwo\n');

    const diff = await history.diff(2);
    assert.equal(diff.kind, 'text');
    assert.equal(diff.added, 1);

    history.noteApplied(1);
    await history.add({
      turn: 3, path: 'A', display: 'A', tool: 'write', time: 4, agentSessionId: 's',
      before: one, after: await put('fresh\n'), added: 1, deleted: 1,
    });
    const summary = history.summary();
    assert.equal(summary.edits.length, 2);
    assert.equal(summary.edits[1].turn, 3);
    assert.equal(summary.appliedPoint, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('host captures tool edits and restores, forces, and branches', async () => {
  const dir = await tempDir();
  const fileA = join(dir, 'a.txt');
  const fileB = join(dir, 'b.txt');
  const routes = new Map();
  const handlers = new Map();
  let dispose;

  const fs = {
    async resolve(path) {
      return { targetKey: path, displayPath: path };
    },
    processPath(target) {
      return target.targetKey;
    },
    async stat(target) {
      try {
        const { stat } = await import('node:fs/promises');
        const info = await stat(target.targetKey);
        if (!info.isFile()) return { type: 'directory', size: info.size };
        return { type: 'file', size: info.size };
      } catch (error) {
        if (error?.code === 'ENOENT') return undefined;
        throw error;
      }
    },
    async readBytes(target, _signal, maxBytes) {
      const { stat } = await import('node:fs/promises');
      const info = await stat(target.targetKey).catch(() => undefined);
      if (info === undefined) {
        const error = new Error('missing');
        error.code = 'FS_NOT_FOUND';
        throw error;
      }
      if (info.size > maxBytes) {
        const error = new Error('too large');
        error.code = 'FS_TOO_LARGE';
        throw error;
      }
      return readFile(target.targetKey);
    },
    async writeText(target, content) {
      await writeFile(target.targetKey, content);
    },
    async deleteFile(target) {
      const { unlink } = await import('node:fs/promises');
      await unlink(target.targetKey);
    },
  };

  const ctx = {
    fs,
    logger: { warn() {}, info() {} },
    get() { return undefined; },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route.fetch);
          return () => routes.delete(route.path);
        },
      },
    },
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    effect(factory) {
      dispose = factory();
      return () => {};
    },
  };

  apply(ctx);
  const session = { id: 'session-1', header: { cwd: dir } };
  handlers.get('session/created')(session);

  const write = async (tool, callId, path, content) => {
    const target = { targetKey: path, displayPath: path };
    const actor = { name: tool, callId, agent: { session } };
    const intent = await handlers.get('fs/write-intent')(target, actor, async () => undefined);
    assert.equal(intent, undefined);
    await writeFile(path, content);
    await handlers.get('tools/post-execute')(actor, {}, async () => ({ kind: 'accept' }));
  };

  try {
    await writeFile(fileB, 'old\n');
    await write('write', 'c1', fileA, 'one\n');
    await write('write', 'c2', fileB, 'new\n');
    await write('edit', 'c3', fileA, 'one\ntwo\n');

    const list = async () => {
      const response = await routes.get('/api/ai-edits.list')(new Request(`http://x/api/ai-edits.list?sessionId=session-1`));
      return response.json();
    };
    const restore = async (body) => {
      const response = await routes.get('/api/ai-edits.restore')(new Request('http://x/api/ai-edits.restore', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }));
      return { status: response.status, body: await response.json() };
    };

    let current = await list();
    assert.equal(current.edits.length, 3);
    assert.equal(current.appliedPoint, 3);

    const diffResponse = await routes.get('/api/ai-edits.diff')(
      new Request('http://x/api/ai-edits.diff?sessionId=session-1&id=2'),
    );
    const diff = await diffResponse.json();
    assert.equal(diff.kind, 'text');
    assert.equal(diff.added, 1);

    let restored = await restore({ sessionId: 'session-1', from: 3, to: 0, force: false });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.ok, true);
    await assert.rejects(readFile(fileA), /ENOENT/);
    assert.equal(await readFile(fileB, 'utf8'), 'old\n');

    restored = await restore({ sessionId: 'session-1', from: 0, to: 3, force: false });
    assert.equal(restored.body.ok, true);
    assert.equal(await readFile(fileA, 'utf8'), 'one\ntwo\n');
    assert.equal(await readFile(fileB, 'utf8'), 'new\n');

    await writeFile(fileB, 'user changed\n');
    restored = await restore({ sessionId: 'session-1', from: 3, to: 0, force: false });
    assert.equal(restored.status, 409);
    assert.equal(restored.body.ok, false);
    const conflictPaths = restored.body.conflicts.map((conflict) => conflict.path);
    assert.deepEqual(conflictPaths, [fileB]);

    restored = await restore({ sessionId: 'session-1', from: 3, to: 0, force: true });
    assert.equal(restored.body.ok, true);
    assert.equal(await readFile(fileB, 'utf8'), 'old\n');

    current = await list();
    assert.equal(current.appliedPoint, 0);

    await write('write', 'c4', fileA, 'fresh\n');
    current = await list();
    assert.equal(current.edits.length, 1);
    assert.equal(current.edits[0].turn, 0);
    assert.equal(current.appliedPoint, 1);
    assert.equal(await readFile(fileA, 'utf8'), 'fresh\n');
    assert.equal(hashBytes(Buffer.from('fresh\n')).length, 64);
  } finally {
    if (dispose !== undefined) await dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
