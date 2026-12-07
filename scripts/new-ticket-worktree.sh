#!/usr/bin/env bash
#
# Creates a worktree for a ticket.
#
# Why this script exists: the manual way of doing this went wrong three times
# in one session — `node_modules` was missing in the new worktree, the
# `.gitignore` entry did not match the symlink, and a branch name that shared a
# prefix with an existing branch made `git` refuse to lock the ref. This script
# does the boring part once, the right way.
#
# Usage:
#   scripts/new-ticket-worktree.sh <ticket-number> <branch-name>
#
# Example:
#   scripts/new-ticket-worktree.sh 42 feature/manual-range
#
# The branch is created as `ticket/<ticket-number>-<branch-name>`. The
# `ticket/` prefix keeps ticket branches from colliding with the long-lived
# branches (`feat/*`), which is what caused the "cannot lock ref" failure.
#
# The worktree is created next to the repository, in
# `../<repo-name>-worktrees/<branch-name>/`, and `node_modules` is symlinked
# into it so `npm test` works without a fresh install.

set -euo pipefail

usage() {
  echo "usage: scripts/new-ticket-worktree.sh <ticket-number> <branch-name>" >&2
  echo "example: scripts/new-ticket-worktree.sh 42 feature/manual-range" >&2
}

if [ "$#" -ne 2 ]; then
  usage
  exit 2
fi

ticket_number="$1"
branch_name="$2"

if ! printf '%s' "$ticket_number" | grep -Eq '^[0-9]+$'; then
  echo "error: the ticket number must be a number, got '$ticket_number'" >&2
  exit 2
fi

if ! printf '%s' "$branch_name" | grep -Eq '^[A-Za-z0-9._/-]+$'; then
  echo "error: the branch name may only contain letters, digits, '.', '_', '/' and '-'" >&2
  exit 2
fi

repo_root="$(git rev-parse --show-toplevel)"
repo_name="$(basename "$repo_root")"
branch="ticket/${ticket_number}-${branch_name}"
worktree_dir="$(cd "$(dirname "$repo_root")" && pwd)/${repo_name}-worktrees/${branch_name}"

cd "$repo_root"

if git show-ref --verify --quiet "refs/heads/${branch}"; then
  echo "error: the branch '${branch}' already exists" >&2
  exit 1
fi

if [ -e "$worktree_dir" ]; then
  echo "error: the worktree directory '${worktree_dir}' already exists" >&2
  exit 1
fi

# The base commit is resolved to a SHA on purpose. Passing the name "master"
# to `git worktree add` makes git treat it as a remote branch and create a
# local "master" instead of the branch given with -b — the worktree then lands
# on the wrong branch. A SHA has no such ambiguity.
base_commit="$(git rev-parse --verify 'master^{commit}' 2>/dev/null || true)"
if [ -z "$base_commit" ]; then
  base_commit="$(git rev-parse --verify 'origin/master^{commit}' 2>/dev/null || true)"
fi
if [ -z "$base_commit" ]; then
  echo "error: no base commit found (neither 'master' nor 'origin/master')" >&2
  exit 1
fi

git worktree add -b "$branch" "$worktree_dir" "$base_commit"

# The worktree must be on the branch the script announced.
actual_branch="$(git -C "$worktree_dir" rev-parse --abbrev-ref HEAD)"
if [ "$actual_branch" != "$branch" ]; then
  echo "error: the worktree is on '${actual_branch}', expected '${branch}'" >&2
  exit 1
fi

# `node_modules` is a symlink here, so the .gitignore entry must match a
# symlink — `node_modules` without a trailing slash, not `node_modules/`.
if [ ! -e "$worktree_dir/node_modules" ]; then
  ln -s "${repo_root}/node_modules" "${worktree_dir}/node_modules"
fi

echo "worktree: ${worktree_dir}"
echo "branch:   ${branch}"
echo
echo "next:"
echo "  cd ${worktree_dir}"
echo "  npm test"
