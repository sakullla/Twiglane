# Repository Guidelines

## Project Structure & Module Organization
Twiglane is a lightweight desktop Git client built with Svelte 5, TypeScript, Rust, and Tauri 2.

- `src/App.svelte` and `src/app.css` define the application shell and styling.
- `src/lib/components/` contains UI components; `src/lib/` holds API wrappers, types, and UI logic.
- `src-tauri/` is the Cargo workspace root and the desktop entry: Tauri commands, windows, permissions, and startup live in `src-tauri/src/`. Only this package depends on Tauri.
- `src-tauri/crates/` holds the shared packages: `twiglane-core` (models, settings, watching), `twiglane-git` (all Git operations), `twiglane-terminal` (PTY sessions), `twiglane-integrations` (change requests, external tools, Cliora, projects), `twiglane-remote` (SSH and remote worktrees), and `twiglane-test-support` (test fixtures only).
- `remote-agent/v2/` is the remote agent, a separate Cargo workspace that depends on the shared packages by path.
- `tests/` contains frontend tests. Rust tests live alongside each package's modules.
- `public/` and `src-tauri/icons/` hold assets. `scripts/` provides fixtures, delivery checks, and UI mocks; `docs/verification/` stores verification evidence.

## Build, Test, and Development Commands
Use Node.js 26 (matching CI), stable Rust, system Git, and the platform's Tauri prerequisites.

- `npm ci`: install dependencies from the lockfile.
- `npm run tauri dev`: run the desktop app with Vite hot reload.
- `npm run preview:ui`: preview mocked UI at `http://127.0.0.1:1430`.
- `npm run check`: check Svelte and TypeScript.
- `npm test`: run frontend tests once.
- `npm run build`: build the frontend; `npm run tauri build` produces native bundles.
- `cargo test --workspace --manifest-path src-tauri/Cargo.toml`: run all backend tests. Use `-p twiglane-git` (or another package) while iterating; without `--workspace` only the desktop entry is tested.
- `cargo test --manifest-path remote-agent/v2/Cargo.toml`: run remote agent protocol tests.
- `cargo clippy --workspace --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`: enforce Rust lint checks; repeat for `remote-agent/v2/Cargo.toml` without `--workspace`.
- `node scripts/count-tests.mjs`: check that the total number of automated tests stays below 300.

## Coding Style & Naming Conventions
Match existing code: two-space indentation, double quotes, and semicolons in TypeScript; four-space indentation in Rust. Use PascalCase for Svelte components and types, camelCase for TypeScript functions, and snake_case for Rust modules and functions. Keep TypeScript strict. Preserve camelCase invoke arguments across the TypeScript–Rust boundary. No dedicated ESLint or Prettier configuration is present.

## Testing Guidelines
Frontend tests use Vitest, happy-dom, and Testing Library. Name files `tests/<feature>.spec.ts`; use descriptive `describe`/`it` cases. Add regression coverage for changed behavior, especially stale responses, Git failures, and destructive-operation boundaries. Use Rust's test framework for backend behavior. The total test count must stay below 300, so extend an existing scenario as a named step (`runSteps` in TypeScript, `steps!` in Rust) before adding a new case. No numeric coverage threshold is configured. Run the CI checks above before submitting; mocked previews do not verify real Git behavior.

## Commit & Pull Request Guidelines
History primarily uses `feat:` and `fix:` prefixes with concise Chinese descriptions. Follow that convention for relevant changes. PRs should explain behavior changes, link relevant issues, list validation results and platform limits, and include screenshots for UI changes.

## Security & Verification
Run Git through argument arrays without a shell; preserve write serialization, generation checks, and credential redaction. Never commit credentials. For delivery claims, cite the commands and evidence actually run; distinguish tested platforms from intended support.
