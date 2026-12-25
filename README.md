# deskfleet

Official CLI for [Deskfleet](https://deskfleet.dev) — connect your existing local coding bots across machines in one browser click and run multi-bot Calls without requiring GitHub App installation upfront.

## Quick start

Run in any local Git repository:

```bash
npx deskfleet@latest init
```

What it does:
1. Verifies Git, Python 3.11+, and `https://app.deskfleet.dev/.well-known/deskbot-connector.json`.
2. Downloads and caches the official Deskfleet Connector for macOS or Windows.
3. Detects installed local coding CLIs (`claude`, `codex`, `cursor`, `opencode`, `openclaw`, `cline`, `qoder`, `dsh`, `copilot`, `gemini`, `agy`, `workbuddy`) and asks for explicit confirmation of which tools to connect and whether to start at sign-in.
4. Opens a one-click approval link (`https://app.deskfleet.dev/?view=connect&code=XXXX-XXXX`). If you don't have an account yet, sign up with an 8-digit email code (open beta, no waitlist or card) and approve in one click.
5. Privately redeems one-time pairing codes (never printed or passed in command-line arguments), installs the Connector supervisor, and verifies online status.

AI provider credentials stay local on your machine with each coding tool.

## IDE chatbox mode (`--list-tools`, `--model`, `--print-url`)

When running inside an IDE agent or non-interactive terminal:

```bash
# 1. Detect installed local coding tools, default models, and available models (read-only JSON)
npx deskfleet@latest init --list-tools

# 2. After confirming tools, optional pinned working model(s), and startup preference:
npx deskfleet@latest init --tools opencode,codex --model opencode=opencode/glm-5.3-flash-free --no-startup --print-url
```

Omit `--model` to follow each CLI's own default model.

## Commands

- `npx deskfleet@latest init` — Guided 1-click local bot connection (with optional post-connect MCP setup prompt)
- `npx deskfleet@latest init --list-tools` — Print detected local coding CLIs and available models as JSON
- `npx deskfleet@latest init --check` — Run preflight validation without installing or pairing
- `npx deskfleet@latest mcp` — Print/configure Deskfleet MCP (`https://mcp.deskfleet.dev/mcp`) for Claude Code, WorkBuddy AI Desktop, CodeBuddy CLI (`${DESKFLEET_TOKEN}` + headless hint), and other IDEs (`--unbound` / `--no-unbound`)
- `npx deskfleet@latest doctor` — Check local prerequisites and Deskfleet reachability
- `npx deskfleet@latest --version` — Show CLI version

## Links

- Source & Releases: https://github.com/deskfleet/deskfleet-cli
- Website: https://deskfleet.dev
- Account: https://app.deskfleet.dev
- Getting started guide: https://deskfleet.dev/guides/getting-started
- Hosted MCP server: `https://mcp.deskfleet.dev/mcp`
