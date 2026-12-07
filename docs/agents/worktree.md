# Ticket worktrees

When a ticket needs its own branch, create the worktree with the script — do
not write the `git worktree` incantation by hand.

```bash
scripts/new-ticket-worktree.sh <ticket-number> <branch-name>
```

Example:

```bash
scripts/new-ticket-worktree.sh 42 feature/manual-range
```

What the script does:

- creates the branch `ticket/<ticket-number>-<branch-name>` off `master`;
- creates the worktree in `../<repo-name>-worktrees/<branch-name>/`;
- symlinks `node_modules` from the main checkout, so `npm test` works without
  a fresh install;
- prints the worktree path and the branch.

Remove it when the ticket is done:

```bash
git worktree remove --force ../<repo-name>-worktrees/<branch-name>
git branch -D ticket/<ticket-number>-<branch-name>
```

## Why the details look the way they do

Four things went wrong when this was done by hand, and the script exists so
they cannot go wrong again:

- **`node_modules` was missing.** A fresh worktree has no dependencies. The
  script symlinks the main checkout's `node_modules` into it.
- **The `.gitignore` entry did not match the symlink.** The entry has to be
  `node_modules` (no trailing slash) — `node_modules/` matches directories
  only, not a symlink.
- **The branch name collided.** A branch named `feat/auto-translate/t2-x`
  cannot be created while `feat/auto-translate` exists — `git` reports
  "cannot lock ref". Ticket branches therefore use the `ticket/` prefix,
  which no long-lived branch uses.
- **The worktree landed on the wrong branch.** `git worktree add -b <new>
  <path> master` does not always create `<new>`: when the clone has no local
  `master`, git treats `master` as a remote branch, creates a local `master`
  and puts the worktree on *it* — the `-b` branch never appears. The script
  therefore resolves the base commit to a SHA first (a SHA has no remote
  ambiguity) and verifies the worktree's branch afterwards.
