# Slim NAS-optimized build of Agent Hub (multi-stage, bookworm-slim, no Chromium/media/compilers).
# Build via: docker compose -f docker-compose.yaml -f docker-compose.nas.yaml up -d --build

FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS app-builder
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev \
 && npm cache clean --force \
 && rm -rf /root/.npm/_cacache

FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

ARG PUID=1000
ARG PGID=10
ARG ALLOW_SUDO=true
ARG INSTALL_AGY=true
ARG EXTRA_APT_PACKAGES=""
ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TERM=xterm-256color \
    HOME=/home/dev \
    USER=dev \
    WORKSPACE=/workspace \
    BROWSER=/usr/local/bin/hub-open \
    NPM_CONFIG_PREFIX=/opt/tools/npm \
    UV_TOOL_DIR=/home/dev/.local/uv/tools \
    UV_TOOL_BIN_DIR=/home/dev/.local/bin \
    PATH=/home/dev/.local/tools/bin:/home/dev/.local/bin:/opt/tools/npm/bin:/opt/tools/bin:$PATH

# --- Minimal runtime system packages (no Chromium, X11, media tools, or compilers) ---
RUN apt-get update && apt-get install -y --no-install-recommends \
      curl ca-certificates gnupg \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends \
      git git-lfs gh tmux jq ripgrep fd-find less \
      nano openssh-client rsync sudo \
      procps unzip zip tini sqlite3 \
      python3 python-is-python3 python3-venv \
      $EXTRA_APT_PACKAGES \
 && ln -sf /usr/bin/fdfind /usr/local/bin/fd \
 && rm -rf /var/lib/apt/lists/*

# --- Unprivileged user (Claude Code refuses some modes as root) ------------
RUN userdel -r node 2>/dev/null || true \
 && (getent group "${PGID}" >/dev/null || groupadd -g "${PGID}" dev) \
 && useradd -m -u "${PUID}" -g "${PGID}" -s /bin/bash dev \
 && if [ "$ALLOW_SUDO" = "true" ]; then \
      echo 'dev ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/dev && chmod 0440 /etc/sudoers.d/dev; \
    fi \
 && mkdir -p /opt/tools/npm /opt/tools/bin /workspace \
 && chown -R "${PUID}:${PGID}" /opt/tools /workspace

# Tool dirs are owned by `dev` so the CLIs can self-update without root.
USER dev

# --- Coding agent CLIs (omits agent-browser) -------------------------------
RUN npm install -g \
      @anthropic-ai/claude-code \
      @openai/codex \
      opencode-ai \
      @earendil-works/pi-coding-agent \
      @google/gemini-cli \
      @qwen-code/qwen-code \
      cline \
 && npm cache clean --force \
 && rm -rf /home/dev/.npm/_cacache

# uv/uvx (fast Python venv & tool installer)
RUN curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/opt/tools/bin sh \
 && /opt/tools/bin/uv --version

# Antigravity CLI (agy)
RUN if [ "$INSTALL_AGY" = "true" ]; then \
      if curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /opt/tools/bin \
         && test -x /opt/tools/bin/agy; then \
        /opt/tools/bin/agy --version || true; \
      elif [ "$(dpkg --print-architecture)" = "amd64" ]; then \
        echo "Antigravity (agy) install failed" >&2; exit 1; \
      else \
        echo "WARNING: Antigravity (agy) is not available for $(dpkg --print-architecture); skipping" >&2; \
      fi; \
    fi

# --- Web UI ----------------------------------------------------------------
USER root
WORKDIR /app
COPY --from=app-builder /app/node_modules ./node_modules
COPY app/ ./
RUN rm -rf /app/test
COPY tmux.conf /etc/tmux.conf
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
COPY hub-open /usr/local/bin/hub-open
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/hub-open \
 && for b in xdg-open x-www-browser www-browser sensible-browser; do ln -sf /usr/local/bin/hub-open /usr/local/bin/$b; done \
 && printf '%s\n' \
      'export PATH="$HOME/.local/tools/bin:$HOME/.local/bin:/opt/tools/npm/bin:/opt/tools/bin:$PATH"' \
      'export NPM_CONFIG_PREFIX="$HOME/.local/tools"' \
      'export UV_TOOL_DIR="$HOME/.local/uv/tools" UV_TOOL_BIN_DIR="$HOME/.local/bin"' \
      > /etc/profile.d/agent-hub.sh

EXPOSE 7681 7682
LABEL org.opencontainers.image.source="https://github.com/rpeters1430/ai-agent" \
      org.opencontainers.image.description="Agent Hub (NAS slim): browser terminal UI for coding agent CLIs"
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:7681/healthz >/dev/null || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
