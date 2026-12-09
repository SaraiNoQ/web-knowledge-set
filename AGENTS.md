# Project map

- `src/`: React/Vite UI and product workflows; `server/`: local Node service and SQLite.
- `shared/`: browser/service types; `extension/`: Chrome and Firefox clipper.
- `cloud/`: Cloudflare Workers, D1 migrations and deployment config; `src-tauri/`: desktop shell.
- `tests/`, `e2e/`: unit/integration and Playwright checks; `scripts/`: build, release and validation tools.
- `docs/`: product and engineering docs; `licenses/`: reviewed license overrides; `.github/`: CI and release workflows.
- Keep `AGENTS.md` and `CLAUDE.md` identical.

# Development workflow

For ordinary tasks, finish when the requested change works in the working tree and the relevant check passes. Continue through a PR, merge or deployment when that is part of the requested delivery.

1. Check `git status`. Continue the task branch, or branch from current `main` for a new task. Preserve other work. Read the affected files and their callers.
2. Make the smallest complete change. Reuse existing helpers and dependencies. A routine fix needs no separate plan, feature-ledger entry, version bump or release notes.
3. Verify the affected behavior using the table below. Reuse a passing result while its inputs and toolchain match. Report the change, what passed and any remaining gap.

| Change | Check |
| --- | --- |
| Docs or contributor rules | `git diff --check`. Keep the two contributor files identical. |
| Visible UI | One focused browser check of the affected view or interaction, unless the user asks to skip the browser. For UI logic, also type-check the affected project. |
| Non-visual UI logic | Type-check the affected project and run the relevant regression. |
| Service, cloud, extension or native | Check the affected module. Build or dry-run when needed to exercise the change. |
| Security, auth, migrations, recovery, deletion or complex cross-layer changes | Add independent review of the affected change. Exercise compatibility and data preservation where applicable. |

Use available local dependencies with Node `24.19.0` and pnpm `11.7.0`. Use the relevant CI result if it already covers the change. When a required check cannot run locally or in applicable CI, use the isolated developer server. Setup and release commands are in [the workflow guide](docs/DEVELOPMENT_WORKFLOW.md).

To deliver to `main`, use one PR and wait for its required checks. Fix any blockers and merge under branch protection. CI selects checks by changed paths. Full acceptance, production deployment, desktop packaging and AMO signing run only for explicitly requested delivery. For a production release, follow the workflow guide, including its migration and recovery rules.
