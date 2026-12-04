# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Agent Hub: a single Docker image that bundles several coding-agent CLIs (Claude Code, Codex, OpenCode, Pi, Antigravity `agy`, Gemini CLI, Qwen Code, Cline) plus `gh`, behind a password-protected web UI with browser terminals. Agent sessions run in **tmux** inside the container. The Node app lives in `app/`. The repo root holds the image and deploy files (`Dockerfile`, `entrypoint.sh`, `docker-compose*.yaml`, `tmux.conf`, `hub-open`).

## Commands

Run everything from `app/`. The Node version comes from `.nvmrc`, which currently says 26 and matches the Dockerfile base image. The README still says Node 22.

```bash
npm ci
npm run check                      # ESLint + full node:test suite (what CI gates on)
npm run lint
npm test                           # node --test test/*.test.js
node --test test/agents.test.js    # single test file
node --test --test-name-pattern="review" test/runner.test.js   # single test by name
```

CI also runs `node --check` on every file in `*.js automations/*.js public/js/*.js test/*.js` and `npm audit --omit=dev --audit-level=high`.

- Many tests (server, runner, end-to-end) need `tmux` and real `git`, and **skip themselves** when tmux is missing (for example on Windows). A pass on a machine without tmux covers much less.
- `test/ui.test.js` drives an already-installed Chrome/Chromium through `playwright-core`. Nothing gets downloaded. Set `CHROME_PATH` if the browser isn't found.
- Image-level check: `docker build -t agent-hub:local . && scripts/smoke-test.sh agent-hub:local`
- Local image build with build args: `docker compose -f docker-compose.yaml -f docker-compose.build.yaml up -d --build`

## Architecture

**Backend (CommonJS, `app/`)**
- `server.js`: Express API, auth (HMAC-signed session cookie, login rate limit), and the `/ws/term` WebSocket. That socket spawns `tmux attach-session` through `node-pty`. `POST /api/sessions` builds a shell command and starts a detached tmux session with metadata in tmux options (`@agent`, `@repo`, `@label`, `@wt`, `@hub_context`). After the agent exits, the pane drops into `bash -l`. Running `node server.js` starts listening. Tests `require()` the module and call the exported `start()`/`stop()` instead.
- `agents.js` is the **single source of truth** for the agent CLIs. Each entry in `AGENTS` defines the interactive `cmd`, the optional `yolo` command, the npm `pkg` or `installer`, and a `headless(model, loopGuard, endpoint)` builder that returns the unattended shell command. The headless command reads its prompt from `"$P"`. `LOGINS`, `HEADLESS_AGENTS` and `UPDATABLE_TOOLS` are all derived from it. To add a CLI, edit `agents.js` and add the npm install in the `Dockerfile`.
- Feature modules expose `register(app, wrap, helpers)` and receive shared helpers from `server.js` (`run`, `repoDir`, `SAFE_NAME`, …), so they don't import it. Modules that work this way: `workspace.js`, `envstore.js`, `automations/routes.js`, and others.
- `ollama.js` (largest module) and `context.js` handle local and OpenAI-compatible model endpoints. They resolve a model to an endpoint, verify the real context window (for llama.cpp they call `/props`, cached for 5 minutes), compute output and compaction budgets, and generate per-CLI launch env/args. `ollama.js` also writes managed blocks into the CLIs' own config files (`~/.codex/config.toml`, OpenCode, Pi), bracketed by `# --- agent-hub ollama start/end ---` markers.
- Context sources for a model, in order of preference: live verification (`prepareModelEndpoint`, used by every launch), the in-memory observation (5-minute TTL), then the last saved check in `~/.agent-hub/context-checks.json` (`peekModelContext`/`bestContext`). The saved check is only used for saved configs and display, never for launches. Ollama per-model overrides live in `settings.ollama.contextOverrides`, custom providers' in `provider.contextOverrides`. Both can only lower the window below the verified server context.
- `modelcheck.js` builds the "Context & compatibility check" report (`/api/models/*`). Per model × CLI it compares the launch limits (`cliContextSettings`), the saved Pi/OpenCode config and the Lab results (`modeltest.getResults()`), and labels each finding with a fix (`check`/`sync`/`raise`/`test`) that the UI (`public/js/modelcheck.js`) turns into a button.
- `agentstream.js` wraps headless runs that use JSON output. It prints a readable log and kills the agent when the same tool call returns the same result N times (the loop guard).
- `preview.js` proxies dev servers on a **separate port/origin** (container port 7682). Previewed pages therefore can't call the Hub API, and Hub cookies are stripped from proxied requests. Don't merge it back onto the main origin. `PREVIEW_SAME_ORIGIN` exists only as a legacy opt-in.
- `errors.js`: use `wrap()` for async route handlers and `notFound()` for 404s.
- Terminal WebSocket protocol (`/ws/term`): the server sends raw pty output as text frames. The client sends JSON messages:
  - `{t:'i', d}` input
  - `{t:'r', c, r}` resize
  - `{t:'pause'}` / `{t:'resume'}` flow control. `public/js/terminals.js` sends these when xterm's pending writes pass high/low watermarks. The server also pauses the pty on its own while `ws.bufferedAmount` is high, and pings every 30 s to drop half-open sockets.
  - Reconnects call `term.reset()`, because tmux redraws everything on attach.
  - Open tabs persist in localStorage (`openTabs`) and are restored on load.
- PWA: `public/manifest.webmanifest`, `public/sw.js` (registered by `public/js/pwa.js`, secure contexts only) and `public/offline.html`. The service worker must keep bypassing `/api/`, `/ws/` and `/preview/`. `offline.html` can't use inline scripts (CSP `script-src 'self'`).

**Automations (`app/automations/`)** poll GitHub's REST API, so no webhook is needed. `index.js` documents how the work is split: store, validate, github, prompts, queue, runner, polling, routes. Things to know:
- `store.ctx`, `store.data` and `store.jobs` are **reassigned at runtime**. Always read them as `store.x` and never destructure them.
- `runner.js` and `queue.js` depend on each other circularly, so `runner.js` uses `queue` through the module object.
- Each job gets its own git worktree under `/workspace/.worktrees/<repo>/<branch>` and runs the agent's headless command in tmux. Git operations on the same clone are serialized with `withLock`.
- Every comment the bot posts carries the `<!-- agent-hub -->` marker (`MARK`), which keeps the bot from reacting to its own comments.

**Frontend (`app/public/`)** uses native ES modules with **no build step**. `public/js/main.js` is the entry point and calls each module's `init()` in a fixed order. Each module covers one tab or feature. xterm.js is served from `node_modules` at `/vendor/*` and loaded as classic-script globals (`Terminal`, `FitAddon`, `WebLinksAddon`). ESLint `no-undef` therefore catches cross-file typos, so every cross-module name must be an explicit `import`.

## Conventions and gotchas

- ESLint flags real mistakes only and has no style rules. Unused variables must be prefixed `_`. Empty `catch {}` blocks are allowed.
- Several modules read `HOME`, `WORKSPACE` and `UI_PASSWORD` **at require time**. Tests create a temp dir and set `process.env` (including `GIT_CONFIG_GLOBAL` and `TMUX_TMPDIR`, which give each test its own tmux server) *before* requiring the code under test. Follow that pattern.
- Persistent state lives in `~/.agent-hub/` (`sessions.json`, `env.sh` with mode 600, `model-tests.json`, automation state). Saved API keys reach sessions by sourcing `env.sh` (`envstore.sourceLine()`). Keep secrets off command lines, where `ps` would show them.
- Quote values for generated shell commands with the existing helpers (`shQ` in `agents.js`, `ollama.shellEnv`). Validate model names against `ollama.MODEL_RE` and session or repo names against `SAFE_NAME`.
- In the container, CLI self-updates install into `~/.local/tools` on the home volume. That directory comes first in PATH and survives rebuilds.
- CI pushes to GHCR (`ghcr.io/rpeters1430/ai-agent`) only after the smoke test passes, on pushes to `main`. Renovate keeps npm packages and Action/base-image digests up to date.
