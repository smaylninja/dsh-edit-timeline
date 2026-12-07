window.__ModuleLoader__.load({
  id: '@local/dsh-ai-edits',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useState, useSyncExternalStore } = React;

    const NS = 'aiEdits';

    /** English browser dictionary. */
    const en = {
      'bar.aria': 'AI edit history',
      'bar.label': 'AI edits',
      'bar.undo': 'Undo the last AI edit',
      'bar.redo': 'Redo the next AI edit',
      'bar.revertAll': 'Revert all AI edits',
      'bar.reverted': 'Everything reverted',
      'bar.progress': 'applied',
      'turn.title': 'AI edits',
      'turn.files': 'Files',
      'turn.revert': 'Rewind to before this turn',
      'turn.restore': 'Forward to after this turn',
      'turn.show': 'Show edits',
      'turn.hide': 'Hide edits',
      'turn.reverted': 'Reverted',
      'turn.partial': 'Partially reverted',
      'edit.before': 'Restore to before this edit',
      'edit.after': 'Restore to after this edit',
      'edit.undone': 'Reverted',
      'diff.loading': 'Loading comparison...',
      'diff.empty': 'No content changes',
      'diff.binary': 'Binary file',
      'diff.oversized': 'File too large to capture',
      'diff.unavailable': 'Comparison unavailable',
      'diff.coarse': 'Large file: whole-file comparison',
      'conflict.title': 'Files changed outside the agent',
      'conflict.force': 'Revert anyway',
      'action.cancel': 'Cancel',
      'error.restore': 'Restore failed',
      'busy': 'Restoring...',
    };

    /** Russian browser dictionary. */
    const ru = {
      'bar.aria': 'История правок ИИ',
      'bar.label': 'Правки ИИ',
      'bar.undo': 'Отменить последнюю правку ИИ',
      'bar.redo': 'Повторить следующую правку ИИ',
      'bar.revertAll': 'Откатить все правки ИИ',
      'bar.reverted': 'Всё откачено',
      'bar.progress': 'применено',
      'turn.title': 'Правки ИИ',
      'turn.files': 'Файлы',
      'turn.revert': 'Откатить к началу хода',
      'turn.restore': 'Вернуть к концу хода',
      'turn.show': 'Показать правки',
      'turn.hide': 'Скрыть правки',
      'turn.reverted': 'Откачено',
      'turn.partial': 'Откачено частично',
      'edit.before': 'Вернуть состояние до этой правки',
      'edit.after': 'Вернуть состояние после этой правки',
      'edit.undone': 'Откачено',
      'diff.loading': 'Загружаю сравнение...',
      'diff.empty': 'Содержимое не изменилось',
      'diff.binary': 'Двоичный файл',
      'diff.oversized': 'Файл слишком большой для снимка',
      'diff.unavailable': 'Сравнение недоступно',
      'diff.coarse': 'Большой файл: сравнение целиком',
      'conflict.title': 'Файлы изменены вне агента',
      'conflict.force': 'Всё равно откатить',
      'action.cancel': 'Отмена',
      'error.restore': 'Не удалось откатить',
      'busy': 'Откатываю...',
    };

    const LIST_ROUTE = '/api/ai-edits.list';
    const DIFF_ROUTE = '/api/ai-edits.diff';
    const RESTORE_ROUTE = '/api/ai-edits.restore';

    /** One JSON response with a useful error for non-2xx answers. */
    async function readJson(response) {
      const value = await response.json().catch(() => undefined);
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`);
        error.status = response.status;
        error.value = value;
        throw error;
      }
      return value;
    }

    function listUrl(sessionId) {
      return `${LIST_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`;
    }

    function diffUrl(sessionId, id) {
      return `${DIFF_ROUTE}?sessionId=${encodeURIComponent(sessionId)}&id=${encodeURIComponent(String(id))}`;
    }

    async function readList(sessionId, signal) {
      return readJson(await fetch(listUrl(sessionId), { signal, headers: { accept: 'application/json' } }));
    }

    async function readDiff(sessionId, id, signal) {
      return readJson(await fetch(diffUrl(sessionId, id), { signal, headers: { accept: 'application/json' } }));
    }

    /**
     * Ask the Host to restore the timeline point.
     * A conflict answer (409) is returned rather than thrown so the UI can
     * offer a forced retry.
     */
    async function requestRestore(sessionId, from, to, force) {
      const response = await fetch(RESTORE_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId, from, to, force: force === true }),
      });
      const value = await response.json().catch(() => undefined);
      if (response.status === 409) return { ...value, status: 409 };
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`);
        error.value = value;
        throw error;
      }
      return { ...value, status: response.status };
    }

    // --- shared per-Session feed -----------------------------------------

    /** @type {Map<string, ReturnType<typeof createFeed>>} */
    const feeds = new Map();

    function createFeed(sessionId) {
      let state = { status: 'loading', data: null, error: null };
      const listeners = new Set();
      let timer = null;
      let controller = null;
      let refs = 0;

      const publish = (next) => {
        state = next;
        for (const listener of [...listeners]) listener();
      };

      const load = async () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        controller?.abort();
        controller = new AbortController();
        const signal = controller.signal;
        try {
          const data = await readList(sessionId, signal);
          if (!signal.aborted) publish({ status: 'ready', data, error: null });
        } catch (error) {
          if (signal.aborted || error?.name === 'AbortError') return;
          publish({ status: state.data === null ? 'error' : 'stale', data: state.data, error: String(error?.message ?? error) });
        }
      };

      const onVisibility = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') void load();
      };

      const subscribe = (listener) => {
        listeners.add(listener);
        refs += 1;
        if (refs === 1) {
          void load();
          timer = setInterval(() => { void load(); }, 1500);
          if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
        }
        return () => {
          listeners.delete(listener);
          refs -= 1;
          if (refs > 0) return;
          if (timer !== null) clearInterval(timer);
          timer = null;
          controller?.abort();
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
        };
      };

      return {
        subscribe,
        getSnapshot: () => state,
        refresh: load,
      };
    }

    function feedFor(sessionId) {
      let feed = feeds.get(sessionId);
      if (feed === undefined) {
        feed = createFeed(sessionId);
        feeds.set(sessionId, feed);
      }
      return feed;
    }

    function useFeed(sessionId) {
      const feed = useMemo(() => feedFor(sessionId), [sessionId]);
      const state = useSyncExternalStore(feed.subscribe, feed.getSnapshot, feed.getSnapshot);
      return [feed, state];
    }

    // --- small helpers ----------------------------------------------------

    function splitDisplay(display) {
      const value = typeof display === 'string' ? display : '';
      const normalized = value.replaceAll('\\', '/');
      const index = normalized.lastIndexOf('/');
      if (index < 0) return { name: normalized, directory: '' };
      return { name: normalized.slice(index + 1), directory: normalized.slice(0, index) };
    }

    function pluralFiles(count, t) {
      return `${t('turn.files')}: ${count}`;
    }

    function shortPaths(conflicts, limit) {
      const names = conflicts.slice(0, limit).map((conflict) => splitDisplay(conflict.display ?? conflict.path).name);
      return names.join(', ');
    }

    function IconUndo() {
      return h('span', { className: 'dshe-glyph', 'aria-hidden': true }, '↶');
    }

    function IconRedo() {
      return h('span', { className: 'dshe-glyph', 'aria-hidden': true }, '↷');
    }

    // --- diff -------------------------------------------------------------

    function DiffView({ sessionId, editId, t }) {
      const [state, setState] = useState({ status: 'loading' });

      useEffect(() => {
        const controller = new AbortController();
        setState({ status: 'loading' });
        readDiff(sessionId, editId, controller.signal).then(
          (value) => setState({ status: 'ready', value }),
          (error) => {
            if (error?.name === 'AbortError') return;
            setState({ status: 'error' });
          },
        );
        return () => controller.abort();
      }, [sessionId, editId]);

      if (state.status === 'loading') {
        return h('div', { className: 'dshe-diff dshe-diff-note' }, t('diff.loading'));
      }
      if (state.status === 'error') {
        return h('div', { className: 'dshe-diff dshe-diff-note' }, t('diff.unavailable'));
      }
      const value = state.value;
      if (value?.kind !== 'text') {
        const key = value?.kind === 'binary' ? 'diff.binary' : value?.kind === 'oversized' ? 'diff.oversized' : 'diff.unavailable';
        return h('div', { className: 'dshe-diff dshe-diff-note' }, t(key));
      }
      if (!value.hunks || value.hunks.length === 0) {
        return h('div', { className: 'dshe-diff dshe-diff-note' }, t('diff.empty'));
      }
      const rows = [];
      if (value.coarse) rows.push(h('div', { className: 'dshe-diff-note', key: 'coarse' }, t('diff.coarse')));
      for (let hunkIndex = 0; hunkIndex < value.hunks.length; hunkIndex += 1) {
        const hunk = value.hunks[hunkIndex];
        rows.push(h('div', { className: 'dshe-hunk-head', key: `h${hunkIndex}` },
          `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`));
        for (let lineIndex = 0; lineIndex < hunk.lines.length; lineIndex += 1) {
          const line = hunk.lines[lineIndex];
          const kind = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx';
          rows.push(h('div', { className: `dshe-line dshe-line-${kind}`, key: `l${hunkIndex}-${lineIndex}` }, line));
        }
      }
      return h('div', { className: 'dshe-diff' }, rows);
    }

    // --- composer bar -----------------------------------------------------

    function EditBar({ sessionId, t }) {
      const [feed, state] = useFeed(typeof sessionId === 'string' ? sessionId : '');
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      const [conflict, setConflict] = useState(null);

      const data = state.data;
      if (typeof sessionId !== 'string' || sessionId === '') return null;
      const edits = data?.edits ?? [];
      const latest = edits.length;
      const cursor = data?.appliedPoint ?? 0;

      const run = useCallback(async (to, force) => {
        setBusy(true);
        setError(null);
        setConflict(null);
        try {
          const result = await requestRestore(sessionId, data?.appliedPoint ?? 0, to, force);
          if (result.status === 409) {
            setConflict({ ...result, to });
          } else if (!result.ok) {
            setError(`${t('error.restore')}: ${(result.errors ?? []).length}`);
          }
          await feed.refresh();
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        } finally {
          setBusy(false);
        }
      }, [sessionId, data?.appliedPoint, feed, t]);

      if (data === undefined || data === null || latest === 0) return null;

      if (conflict !== null) {
        return h('div', { className: 'dshe-bar dshe-bar-conflict', role: 'alert' },
          h('span', { className: 'dshe-bar-title' }, t('conflict.title')),
          h('span', { className: 'dshe-muted', title: shortPaths(conflict.conflicts ?? [], 8) },
            `${(conflict.conflicts ?? []).length}: ${shortPaths(conflict.conflicts ?? [], 3)}`),
          h('button', { className: 'dshe-btn', type: 'button', disabled: busy, onClick: () => run(conflict.to, true) },
            t('conflict.force')),
          h('button', { className: 'dshe-btn', type: 'button', disabled: busy, onClick: () => setConflict(null) },
            t('action.cancel')));
      }

      return h('div', { className: 'dshe-bar', role: 'group', 'aria-label': t('bar.aria') },
        h('button', {
          className: 'dshe-icon-btn', type: 'button', disabled: busy || cursor === 0,
          title: t('bar.undo'), 'aria-label': t('bar.undo'), onClick: () => run(cursor - 1, false),
        }, h(IconUndo)),
        h('button', {
          className: 'dshe-icon-btn', type: 'button', disabled: busy || cursor === latest,
          title: t('bar.redo'), 'aria-label': t('bar.redo'), onClick: () => run(cursor + 1, false),
        }, h(IconRedo)),
        h('span', { className: 'dshe-bar-title' }, t('bar.label')),
        h('span', { className: 'dshe-count-pill', title: `${cursor} / ${latest}` }, String(latest)),
        cursor === 0
          ? h('span', { className: 'dshe-muted' }, t('bar.reverted'))
          : h('span', { className: 'dshe-muted' }, `${cursor}/${latest}`),
        h('button', {
          className: 'dshe-btn', type: 'button', disabled: busy || cursor === 0,
          onClick: () => run(0, false),
        }, t('bar.revertAll')),
        busy ? h('span', { className: 'dshe-muted' }, t('busy')) : null,
        error !== null ? h('span', { className: 'dshe-error', role: 'alert', title: error }, t('error.restore')) : null);
    }

    // --- turn card --------------------------------------------------------

    function TurnEdits({ sessionId, turn, t }) {
      const [feed, state] = useFeed(typeof sessionId === 'string' ? sessionId : '');
      const [expanded, setExpanded] = useState(false);
      const [diffId, setDiffId] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      const [conflict, setConflict] = useState(null);

      const data = state.data;
      const edits = useMemo(
        () => (data?.edits ?? []).filter((edit) => edit.turn === turn),
        [data, turn],
      );
      if (typeof sessionId !== 'string' || sessionId === '') return null;
      if (data === undefined || data === null || edits.length === 0) return null;

      const cursor = data.appliedPoint;
      const firstIndex = edits[0].index;
      const afterLast = edits[edits.length - 1].index + 1;
      const files = new Set(edits.map((edit) => edit.path)).size;
      const added = edits.reduce((sum, edit) => sum + edit.added, 0);
      const deleted = edits.reduce((sum, edit) => sum + edit.deleted, 0);
      const active = edits.filter((edit) => edit.index < cursor).length;
      const reverted = active === 0;
      const partial = !reverted && active < edits.length;

      const run = async (to, force) => {
        setBusy(true);
        setError(null);
        setConflict(null);
        try {
          const result = await requestRestore(sessionId, cursor, to, force);
          if (result.status === 409) setConflict({ ...result, to });
          else if (!result.ok) setError(`${t('error.restore')}: ${(result.errors ?? []).length}`);
          await feed.refresh();
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        } finally {
          setBusy(false);
        }
      };

      const header = h('div', { className: 'dshe-card-head' },
        h('div', { className: 'dshe-card-title' },
          h('span', { className: 'dshe-spark', 'aria-hidden': true }, '✦'),
          h('span', null, t('turn.title')),
          reverted ? h('span', { className: 'dshe-chip dshe-chip-off' }, t('turn.reverted'))
            : partial ? h('span', { className: 'dshe-chip dshe-chip-partial' }, t('turn.partial')) : null),
        h('div', { className: 'dshe-card-meta' },
          h('span', null, pluralFiles(files, t)),
          h('span', { className: 'dshe-add' }, `+${added}`),
          h('span', { className: 'dshe-del' }, `−${deleted}`)),
        h('div', { className: 'dshe-card-actions' },
          h('button', {
            className: 'dshe-btn', type: 'button', disabled: busy || reverted,
            title: t('turn.revert'), onClick: () => run(firstIndex, false),
          }, t('turn.revert')),
          active < edits.length
            ? h('button', {
              className: 'dshe-btn', type: 'button', disabled: busy,
              title: t('turn.restore'), onClick: () => run(afterLast, false),
            }, t('turn.restore'))
            : null,
          h('button', {
            className: 'dshe-btn dshe-btn-quiet', type: 'button', 'aria-expanded': expanded,
            onClick: () => { setExpanded((value) => !value); setDiffId(null); },
          }, expanded ? t('turn.hide') : t('turn.show'))));

      const conflictLine = conflict === null ? null : h('div', { className: 'dshe-inline-conflict', role: 'alert' },
        h('span', null, `${t('conflict.title')}: ${(conflict.conflicts ?? []).length}`),
        h('button', { className: 'dshe-btn', type: 'button', disabled: busy, onClick: () => run(conflict.to, true) },
          t('conflict.force')),
        h('button', { className: 'dshe-btn dshe-btn-quiet', type: 'button', disabled: busy, onClick: () => setConflict(null) },
          t('action.cancel')));

      const rows = [];
      if (expanded) {
        for (const edit of edits) {
          const done = edit.index < cursor;
          const { name, directory } = splitDisplay(edit.display);
          rows.push(h('div', { className: done ? 'dshe-row' : 'dshe-row dshe-row-off', key: edit.id },
            h('button', {
              className: 'dshe-row-main', type: 'button', 'aria-expanded': diffId === edit.id,
              onClick: () => setDiffId((value) => (value === edit.id ? null : edit.id)),
            },
            h('span', { className: 'dshe-file', title: edit.display }, name),
            directory === '' ? null : h('span', { className: 'dshe-dir', title: edit.display }, directory),
            h('span', { className: 'dshe-counts' },
              h('span', { className: 'dshe-add' }, `+${edit.added}`),
              h('span', { className: 'dshe-del' }, `−${edit.deleted}`)),
            edit.binary ? h('span', { className: 'dshe-chip' }, 'bin') : null,
            edit.oversized ? h('span', { className: 'dshe-chip' }, 'big') : null),
            h('div', { className: 'dshe-row-actions' },
              h('button', {
                className: 'dshe-icon-btn dshe-icon-small', type: 'button',
                disabled: busy || edit.index === cursor,
                title: t('edit.before'), 'aria-label': t('edit.before'),
                onClick: () => run(edit.index, false),
              }, h(IconUndo)),
              h('button', {
                className: 'dshe-icon-btn dshe-icon-small', type: 'button',
                disabled: busy || edit.index + 1 === cursor,
                title: t('edit.after'), 'aria-label': t('edit.after'),
                onClick: () => run(edit.index + 1, false),
              }, h(IconRedo))),
            diffId === edit.id
              ? h(DiffView, { sessionId, editId: edit.id, t })
              : null));
        }
      }

      return h('section', { className: 'dshe-card', 'data-ai-edits-turn': turn },
        header,
        error !== null ? h('div', { className: 'dshe-error', role: 'alert' }, error) : null,
        conflictLine,
        rows);
    }

    // --- styles -----------------------------------------------------------

    const CSS = `
.dshe-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;max-width:max-content;
  margin:6px auto 0;padding:4px 8px 4px 6px;border:1px solid var(--dsw-alias-border-l1);
  border-radius:999px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);
  font-size:12px;line-height:20px;box-shadow:0 1px 2px rgba(0,0,0,.04)}
.dshe-bar-conflict{border-color:var(--dsw-alias-state-warn-primary);border-radius:10px;max-width:none}
.dshe-bar-title{color:var(--dsw-alias-label-secondary);font-weight:500;white-space:nowrap}
.dshe-count-pill{min-width:18px;height:18px;padding:0 5px;border-radius:9px;display:inline-flex;
  align-items:center;justify-content:center;background:var(--dsw-alias-interactive-bg-hover);
  color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.dshe-muted{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.dshe-error{color:var(--dsw-alias-state-error-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:280px}
.dshe-btn{font:inherit;font-size:12px;line-height:18px;border:1px solid var(--dsw-alias-border-l2);
  border-radius:6px;padding:1px 8px;background:transparent;color:var(--dsw-alias-label-primary);
  cursor:pointer;white-space:nowrap}
.dshe-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dshe-btn:disabled{opacity:.45;cursor:default}
.dshe-btn-quiet{border-color:transparent;color:var(--dsw-alias-label-secondary)}
.dshe-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:transparent;
  color:var(--dsw-alias-label-secondary);cursor:pointer;padding:0;font:inherit;line-height:1}
.dshe-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dshe-icon-btn:disabled{opacity:.35;cursor:default}
.dshe-icon-small{width:20px;height:20px;font-size:12px}
.dshe-glyph{font-size:14px;line-height:1;transform:translateY(-.5px)}
.dshe-card{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);
  border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:13px}
.dshe-card-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dshe-card-title{display:flex;align-items:center;gap:6px;font-weight:500;white-space:nowrap}
.dshe-spark{color:var(--dsw-alias-state-business-primary);font-size:12px}
.dshe-card-meta{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary);
  font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
.dshe-card-actions{display:flex;align-items:center;gap:6px;margin-left:auto;flex-wrap:wrap}
.dshe-add{color:var(--dsw-alias-file-diff-added-marker)}
.dshe-del{color:var(--dsw-alias-file-diff-deleted-marker)}
.dshe-chip{display:inline-flex;align-items:center;height:16px;padding:0 6px;border-radius:8px;
  background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-tertiary);font-size:11px}
.dshe-chip-off{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.dshe-chip-partial{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-state-warn-primary)}
.dshe-inline-conflict{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 8px;border-radius:6px;
  background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-state-warn-primary);
  color:var(--dsw-alias-label-secondary);font-size:12px}
.dshe-row{display:grid;grid-template-columns:1fr auto;align-items:center;gap:8px;padding:4px 0;
  border-top:1px solid var(--dsw-alias-separator-primary)}
.dshe-row-off{opacity:.55}
.dshe-row-main{display:flex;align-items:center;gap:6px;min-width:0;padding:2px 0;border:0;
  background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;border-radius:4px}
.dshe-row-main:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dshe-file{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:320px}
.dshe-dir{color:var(--dsw-alias-label-tertiary);font-size:12px;white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis;max-width:220px;direction:rtl;text-align:left}
.dshe-counts{display:inline-flex;gap:4px;font-size:11px;font-variant-numeric:tabular-nums;
  color:var(--dsw-alias-label-tertiary);margin-left:auto}
.dshe-row-actions{display:flex;align-items:center;gap:4px}
.dshe-diff{grid-column:1 / -1;margin:4px 0 8px;padding:6px 0;border-radius:6px;
  background:var(--dsw-alias-markdown-code-block);overflow:auto;max-height:300px;
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.55}
.dshe-diff-note{padding:6px 10px;color:var(--dsw-alias-label-tertiary)}
.dshe-hunk-head{padding:2px 10px;color:var(--dsw-alias-label-tertiary);font-size:11px;
  border-top:1px solid var(--dsw-alias-separator-primary)}
.dshe-hunk-head:first-child{border-top:0}
.dshe-line{padding:0 10px;white-space:pre}
.dshe-line-add{background:var(--dsw-alias-file-diff-added-bg);color:var(--dsw-alias-file-diff-added-marker)}
.dshe-line-del{background:var(--dsw-alias-file-diff-deleted-bg);color:var(--dsw-alias-file-diff-deleted-marker)}
.dshe-line-ctx{color:var(--dsw-alias-label-secondary)}
`;

    function installStyles() {
      const tag = document.createElement('style');
      tag.dataset.plugin = '@local/dsh-ai-edits';
      tag.dataset.pluginCss = '@local/dsh-ai-edits/styles';
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => tag.remove();
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'ai-edits: dictionaries');
        ctx.effect(() => installStyles(), 'ai-edits: styles');

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'ai-edits-bar',
          order: 4,
          locale: NS,
          inject: (sessionId) => ({ sessionId }),
        }, EditBar));

        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'ai-edits-turn',
          order: 40,
          locale: NS,
          inject: (sessionId) => ({ sessionId }),
        }, TurnEdits));
      },
    };
  },
});
