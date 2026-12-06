# AGENTS.md

## Agent skills

### Issue tracker

Issues and specs live as GitHub issues in `bigbirdbrother/vstranslate-cn`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the repo root, ADRs in `docs/adr/`. The glossary's banned words are enforced by `npm run lint:terms` — see `docs/agents/domain.md`.

### Working conventions

How to work in this repo — reading files, waiting for sub-agents, ticket dependencies, review fixed points, ticket worktrees: `docs/agents/tooling.md`.
