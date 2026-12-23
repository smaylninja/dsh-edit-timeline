<p align="center"> 
   <img src="icon_full.svg" width="512" align="middle" alt="">
</p>

Undo/redo timeline for file edits made by the agent (`write`, `edit`,
`str_replace_editor`, `apply_patch`) — no Git commits and no asking the model to
revert its own work.

## UI

- **Pill under the composer** (`AI edits · N`): `↶` undo the last AI edit, `↷`
  redo the next one, **Revert all AI edits** restore every touched file to its
  state before the first AI edit.
- **Card under each finished turn**: rewind to before the turn or forward to
  after it, expand the changed files with `+N −M`, open a per-edit diff, and
  restore the state before/after any individual edit.

The timeline is linear: rewinding to an earlier turn also reverts later turns,
and `↷` brings them back. A new AI edit after a rewind drops the reverted future.

## Install

```text
plugin_manager install_bundle target=D:\dsh-extension
```

Refresh the Web page if the client part does not load automatically. Remove it
with:

```text
plugin_manager remove_bundle target=@local/dsh-ai-edits
```

## How it works

The host plugin captures file bytes on `fs/write-intent`, `fs/edit-intent`, and
`fs/delete-intent`, reads the file again on `tools/post-execute`, and appends a
`before → after` edit to a per-session timeline stored in the temp directory.
Restore writes through `ctx.fs` with the session's sandbox policy. If a file was
changed outside the agent, the plugin reports a conflict and offers a forced
revert. Subagent edits are shown under the root session's turn.

## Limitations

- Shell edits and manual changes are not captured.
- History is lost when DSH restarts.
- Files over 2 MiB are listed but not captured; binary files cannot be restored.
- Conflicts require an explicit “Revert anyway” confirmation.
