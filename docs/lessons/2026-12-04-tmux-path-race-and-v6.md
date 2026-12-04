# tmux test race after the Ubuntu 26.04 upgrade; release v6 (2026-12-04, main session on the machine)

Follows [2026-12-04-libddcutil-2x.md](2026-12-04-libddcutil-2x.md): that work was committed,
pushed and released as v6 from the machine, right after its in-place upgrade to Ubuntu 26.04.1.

## Lessons

- [local] **`make verify` failed on two `real-tmux` tests that the brightness change never
  touched.** With tmux 3.6 on 26.04, `tmux new-session -d -c <dir>` returns before the pane's
  process has changed directory, and `#{pane_current_path}` then still reports the directory the
  server was started from. Six sessions in a row gave the wrong path four times; 0.3 s later all
  six were right. The first test compared `path` straight after creating the session, failed,
  skipped its own clean-up, and so the next test ("kill is an exact match") failed on the two
  leftover sessions. → `newSession()` in `tools/tmux/test/real-tmux.test.ts` now waits until the
  pane reports the directory. One real failure plus one that follows from it looks like two
  bugs; read the first one before the second.
- [local] The same race exists for a user: a session's path on the tmux page can show the
  server's directory for a moment after the session is created. The next poll corrects it.
  Nothing was changed for that.
- [local] `node` on PATH in a shell is nvm's Node 22; the service and `make verify` need Node 24.
  → `PATH=/usr/bin:$PATH make verify`.
- [local] The checkout the service runs from is the working checkout, so `motherapp install`
  says "already up to date" after a push made from it. → `./install.sh --yes` rebuilds and
  restarts.

## Open

- libddcutil4 (the Ubuntu 24.04 package, installed by hand as a stopgap) is still on the machine
  next to libddcutil5. The tool no longer needs it.
- `README.md` still gives Ubuntu 24.04 as the target; only brightness and the test suite were
  checked on 26.04.
