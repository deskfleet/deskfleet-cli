import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";

export const VERSION = "0.2.7";
export const USER_AGENT = `deskfleet-cli/${VERSION}`;
export const DEFAULT_ORIGIN = "https://app.deskfleet.dev";
export const DEFAULT_SITE = "https://deskfleet.dev";
export const DEFAULT_MCP_URL = "https://mcp.deskfleet.dev/mcp";
export const DEFAULT_EDGE_MODE = "cloudflare";
export const EXPECTED_PROTOCOL = "deskbot.connector.v0.2";
export const MAX_TOOLS = 12;
const TOOL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const MAX_LISTED_MODELS = 25;

const TOOL_LABELS = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "Opencode",
  openclaw: "Openclaw",
  cline: "Cline",
  qoder: "Qoder",
  dsh: "Dsh",
  copilot: "GitHub Copilot",
  gemini: "Gemini CLI",
  agy: "Antigravity",
  workbuddy: "WorkBuddy",
};

const GENERIC_CLI_PRESETS = {
  claude: "claude-code",
  dsh: "dsh",
  copilot: "copilot",
  gemini: "gemini",
  agy: "agy",
};

export function normalizeOrigin(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw || "").trim());
  } catch {
    throw new Error(`Invalid Deskfleet origin URL: ${raw}`);
  }
  const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new Error(`Deskfleet origin must use https:// (got ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== "/")) {
    throw new Error("Deskfleet origin must be a bare origin such as https://app.deskfleet.dev.");
  }
  return parsed.origin;
}

export function normalizeToolList(rawTools) {
  const seen = new Set();
  const list = [];
  for (const raw of rawTools) {
    for (const part of String(raw).split(",")) {
      const tool = part.trim().toLowerCase();
      if (!tool) continue;
      if (!TOOL_PATTERN.test(tool)) {
        throw new Error(`Invalid coding tool name: "${part.trim()}".`);
      }
      if (!seen.has(tool)) {
        seen.add(tool);
        list.push(tool);
      }
    }
  }
  if (list.length > MAX_TOOLS) {
    throw new Error(`Select at most ${MAX_TOOLS} tools per machine.`);
  }
  return list;
}

export function defaultAlias(hostname = os.hostname()) {
  const cleaned = String(hostname || "")
    .replace(/\.local$/i, "")
    .replace(/[^A-Za-z0-9 ._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48);
  return cleaned.length >= 2 ? cleaned : "My Computer";
}

export function defaultInstallRoot(platform = os.platform(), env = process.env, homedir = os.homedir()) {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(homedir, "AppData", "Local");
    return path.join(base, "Deskbot");
  }
  return path.join(homedir, ".deskbot");
}

export function defaultWorkspaceDir(homedir = os.homedir()) {
  return path.join(homedir, "deskfleet-workspace");
}

export function expandHome(inputPath, homedir = os.homedir()) {
  const value = String(inputPath || "").trim();
  if (value === "~") return homedir;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(homedir, value.slice(2));
  }
  return value;
}

export function ensureLocalGitWorkspace(targetDir, { allowInit = false } = {}) {
  const expanded = expandHome(targetDir);
  if (!expanded) {
    return { ok: false, reason: "No workspace directory was provided." };
  }
  const resolved = path.resolve(expanded);
  const existing = resolveGitWorkspace(resolved);
  if (existing.ok) {
    return { ok: true, root: existing.root, initialized: false };
  }
  if (!allowInit) {
    return existing;
  }
  fs.mkdirSync(resolved, { recursive: true });
  const initRes = spawnSync("git", ["-C", resolved, "init", "-q"], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  if (initRes.status !== 0) {
    return {
      ok: false,
      reason: `Could not initialize local workspace at ${resolved}: ${(initRes.stderr || initRes.stdout || "git init failed").trim()}`,
    };
  }
  return { ok: true, root: resolved, initialized: true };
}

export function defaultCacheDir(platform = os.platform(), env = process.env, homedir = os.homedir()) {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(homedir, "AppData", "Local");
    return path.join(base, "Deskfleet", "connector-kit");
  }
  return path.join(homedir, ".deskfleet", "connector-kit");
}

export function detectPlatform(platform = os.platform()) {
  if (platform === "darwin") {
    return {
      id: "macos",
      label: "macOS",
      downloadPath: "/downloads/deskbot-worker-macos.zip",
      installerRel: path.join("scripts", "install-deskbot-fleet.py"),
    };
  }
  if (platform === "win32") {
    return {
      id: "windows",
      label: "Windows",
      downloadPath: "/downloads/deskbot-worker-windows.zip",
      installerRel: path.join("scripts", "install-deskbot-fleet.ps1"),
    };
  }
  return {
    id: "linux",
    label: "Linux",
    downloadPath: null,
    installerRel: null,
  };
}

export function parseArgs(argv) {
  const args = [...argv];
  if (args.length === 0) return { command: "help", flags: {} };
  const first = args[0];
  if (first === "--version" || first === "-v") return { command: "version", flags: {} };
  if (first === "--help" || first === "-h") return { command: "help", flags: {} };

  const command = first;
  if (command !== "init" && command !== "doctor" && command !== "mcp") {
    throw new Error(`Unknown command: ${command}`);
  }

  const flags = {
    baseUrl: DEFAULT_ORIGIN,
    edgeMode: DEFAULT_EDGE_MODE,
    tools: null,
    models: [],
    alias: null,
    workspace: null,
    installRoot: null,
    startup: null,
    unbound: null,
    skipMcp: false,
    printUrl: false,
    listTools: false,
    check: false,
    repairInvalidCredentials: false,
    timeoutSeconds: 900,
    json: false,
  };

  for (let i = 1; i < args.length; i++) {
    const token = args[i];
    const nextValue = () => {
      if (i + 1 >= args.length || args[i + 1].startsWith("--")) {
        throw new Error(`Missing value for ${token}`);
      }
      return args[++i];
    };
    if (token === "--help" || token === "-h") {
      return { command: "help", flags: {} };
    } else if (token === "--base-url") {
      flags.baseUrl = normalizeOrigin(nextValue());
    } else if (token === "--edge-mode") {
      const mode = nextValue().trim().toLowerCase();
      if (mode !== "cloudflare") {
        throw new Error(`Unsupported --edge-mode "${mode}". Only "cloudflare" is supported by deskfleet init.`);
      }
      flags.edgeMode = mode;
    } else if (token === "--tools") {
      const parsed = normalizeToolList([nextValue()]);
      flags.tools = [...(flags.tools ?? []), ...parsed];
      flags.tools = normalizeToolList(flags.tools);
    } else if (token === "--model" || token === "--models") {
      flags.models.push(nextValue());
    } else if (token === "--alias") {
      flags.alias = nextValue().replace(/\s+/g, " ").trim();
      if (flags.alias.length < 2 || flags.alias.length > 60) {
        throw new Error("--alias must be 2 to 60 characters.");
      }
    } else if (token === "--workspace") {
      flags.workspace = nextValue();
    } else if (token === "--install-root") {
      flags.installRoot = nextValue();
    } else if (token === "--startup" || token === "--approve-startup") {
      if (flags.startup === false) throw new Error("Cannot pass both --startup and --no-startup.");
      flags.startup = true;
    } else if (token === "--no-startup") {
      if (flags.startup === true) throw new Error("Cannot pass both --startup and --no-startup.");
      flags.startup = false;
    } else if (token === "--unbound") {
      if (flags.unbound === false) throw new Error("Cannot pass both --unbound and --no-unbound.");
      flags.unbound = true;
    } else if (token === "--no-unbound") {
      if (flags.unbound === true) throw new Error("Cannot pass both --unbound and --no-unbound.");
      flags.unbound = false;
    } else if (token === "--skip-mcp") {
      flags.skipMcp = true;
    } else if (token === "--print-url") {
      flags.printUrl = true;
    } else if (token === "--list-tools") {
      flags.listTools = true;
    } else if (token === "--check") {
      flags.check = true;
    } else if (token === "--repair-invalid-credentials") {
      flags.repairInvalidCredentials = true;
    } else if (token === "--json") {
      flags.json = true;
    } else if (token === "--timeout") {
      const n = Number(nextValue());
      if (!Number.isFinite(n) || n < 30 || n > 1800) {
        throw new Error("--timeout must be between 30 and 1800 seconds.");
      }
      flags.timeoutSeconds = Math.floor(n);
    } else {
      throw new Error(`Unknown option: ${token}`);
    }
  }

  return { command, flags };
}

export function printHelp(out = console.log) {
  out(`deskfleet v${VERSION} — Official Deskfleet CLI

Usage:
  deskfleet init [options]   Connect local coding bots in one browser click
  deskfleet mcp [options]    Set up Deskfleet MCP (${DEFAULT_MCP_URL}) for your IDE/CLI
  deskfleet doctor           Check prerequisites, Deskfleet reachability, and local setup
  deskfleet --version        Show CLI version
  deskfleet --help           Show this help

Init options:
  --tools <a,b>              Comma-separated coding tools to connect (e.g. claude,codex)
  --model <spec>             Optional working model override (e.g. openai/gpt-5.4 or
                             opencode=opencode/glm-5.3-flash-free,codex=openai/gpt-5.4).
                             Omit to follow each CLI's own default model.
  --alias <name>             Computer alias shown in Deskfleet (default: hostname)
  --workspace <path>         Exact local Git repository root (default: current Git repo)
  --install-root <path>      Protected Connector folder (default: ~/.deskbot or %LOCALAPPDATA%\\Deskbot)
  --startup | --no-startup   Explicitly choose whether the Connector starts at sign-in (default: no)
  --print-url                Print the browser approval link instead of opening a browser window
                             (recommended when running inside an IDE chatbox)
  --list-tools               Detect local coding CLIs as JSON and stop before any network call
  --check                    Validate prerequisites, workspace, and Connector compatibility only
  --base-url <origin>        Deskfleet account origin (default: ${DEFAULT_ORIGIN})
  --timeout <seconds>        How long to wait for browser approval (30-1800, default: 900)
  --skip-mcp                 Skip the optional post-connect MCP setup prompt

MCP options (deskfleet mcp):
  --unbound | --no-unbound   Choose whether to show instructions for unbound Calls without GitHub
  --json                     Output MCP setup details as JSON

IDE chatbox workflow:
  1. Discover tools:  npx deskfleet@latest init --list-tools
  2. After owner confirms tools & startup choice:
     npx deskfleet@latest init --tools <selected> --no-startup --print-url

Docs:    ${DEFAULT_SITE}/guides/getting-started
Account: ${DEFAULT_ORIGIN}/login?mode=signup
MCP:     https://mcp.deskfleet.dev/mcp`);
}

export function findPython311(platform = os.platform()) {
  const candidates =
    platform === "win32"
      ? [
          { cmd: "python", prefix: [] },
          { cmd: "py", prefix: ["-3"] },
          { cmd: "python3", prefix: [] },
        ]
      : [
          { cmd: "python3", prefix: [] },
          { cmd: "python3.13", prefix: [] },
          { cmd: "python3.12", prefix: [] },
          { cmd: "python3.11", prefix: [] },
          { cmd: "/opt/homebrew/bin/python3", prefix: [] },
          { cmd: "/usr/local/bin/python3", prefix: [] },
          { cmd: "/Library/Frameworks/Python.framework/Versions/3.13/bin/python3", prefix: [] },
          { cmd: "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3", prefix: [] },
          { cmd: "/Library/Frameworks/Python.framework/Versions/3.11/bin/python3", prefix: [] },
        ];

  for (const candidate of candidates) {
    try {
      const res = spawnSync(
        candidate.cmd,
        [...candidate.prefix, "-c", "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}'); sys.exit(0 if sys.version_info >= (3, 11) else 1)"],
        { encoding: "utf8", timeout: 4000, windowsHide: true },
      );
      if (res.status === 0) {
        return {
          cmd: candidate.cmd,
          prefix: candidate.prefix,
          version: (res.stdout || "").trim(),
        };
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export function hasGit() {
  try {
    const res = spawnSync("git", ["--version"], { encoding: "utf8", timeout: 4000, windowsHide: true });
    return res.status === 0 ? (res.stdout || "").trim() : null;
  } catch {
    return null;
  }
}

export function resolveGitWorkspace(candidateDir = process.cwd()) {
  const resolved = path.resolve(candidateDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return { ok: false, reason: `Directory does not exist: ${resolved}` };
  }
  const res = spawnSync("git", ["-C", resolved, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (res.status !== 0 || !res.stdout.trim()) {
    return { ok: false, reason: `Not inside a Git repository: ${resolved}` };
  }
  return { ok: true, root: path.resolve(res.stdout.trim()) };
}

export async function fetchDiscovery(origin, fetchImpl = fetch) {
  const url = `${origin}/.well-known/deskbot-connector.json`;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    redirect: "error",
  });
  if (!response.ok) {
    throw new Error(`Deskfleet connector discovery failed at ${url} (HTTP ${response.status}).`);
  }
  const data = await response.json();
  if (!data || typeof data !== "object" || data.protocol !== EXPECTED_PROTOCOL) {
    throw new Error(`Unexpected Deskfleet connector protocol from ${url}.`);
  }
  if (data.deployment?.origin !== origin) {
    throw new Error(`Deskfleet origin mismatch: expected ${origin}, got ${data.deployment?.origin ?? "none"}.`);
  }
  const endpoints = data.endpoints ?? {};
  for (const key of ["deviceStart", "deviceStatus", "deviceCodes", "pair"]) {
    if (typeof endpoints[key] !== "string" || !endpoints[key].startsWith("/api/")) {
      throw new Error(`Deskfleet at ${origin} does not advertise the required ${key} endpoint.`);
    }
  }
  return data;
}

export function extractZipSafely({ python, zipPath, destDir }) {
  const script = `
import os, pathlib, sys, zipfile
zip_path, dest = sys.argv[1], pathlib.Path(sys.argv[2]).resolve()
dest.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile(zip_path, "r") as zf:
    for info in zf.infolist():
        name = info.filename
        if name.startswith("/") or name.startswith("\\\\"):
            raise SystemExit(f"Unsafe absolute archive path: {name}")
        target = (dest / name).resolve()
        try:
            target.relative_to(dest)
        except ValueError:
            raise SystemExit(f"Unsafe archive traversal path: {name}")
        if info.is_dir():
            target.mkdir(parents=True, exist_ok=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src, open(target, "wb") as dst:
                dst.write(src.read())
            mode = (info.external_attr >> 16) & 0o777
            if mode and os.name != "nt":
                os.chmod(target, mode)
`;
  const res = spawnSync(python.cmd, [...python.prefix, "-c", script, zipPath, destDir], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`Failed to extract Deskfleet Connector package: ${(res.stderr || res.stdout || "unknown error").trim()}`);
  }
}

export async function ensureConnectorKit({
  origin,
  platformInfo,
  python,
  cacheDir = defaultCacheDir(),
  fetchImpl = fetch,
  log = console.log,
}) {
  if (!platformInfo.downloadPath) {
    throw new Error(
      `The packaged Deskfleet desktop Connector currently supports macOS and Windows. On ${platformInfo.label}, follow ${DEFAULT_SITE}/guides/agent-setup.`,
    );
  }
  const downloadUrl = `${origin}${platformInfo.downloadPath}`;
  const headRes = await fetchImpl(downloadUrl, {
    method: "HEAD",
    headers: { "User-Agent": USER_AGENT },
    redirect: "error",
  });
  if (!headRes.ok) {
    throw new Error(`Could not inspect official Connector package at ${downloadUrl} (HTTP ${headRes.status}).`);
  }
  const connectorVersion = (headRes.headers.get("x-connector-version") || "latest").replace(/[^A-Za-z0-9._-]/g, "");
  const connectorCommit = (headRes.headers.get("x-connector-commit") || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  const tag = connectorCommit ? `${platformInfo.id}-${connectorVersion}-${connectorCommit}` : `${platformInfo.id}-${connectorVersion}`;
  const targetDir = path.join(cacheDir, tag);
  const kitRoot = path.join(targetDir, "deskbot-worker");
  const expectedInstaller = path.join(kitRoot, platformInfo.installerRel);

  if (fs.existsSync(expectedInstaller)) {
    return { kitDir: kitRoot, connectorVersion, connectorCommit, cached: true };
  }

  log(`Downloading official Deskfleet Connector (${platformInfo.label}, ${connectorVersion})...`);
  const getRes = await fetchImpl(downloadUrl, {
    method: "GET",
    headers: { "User-Agent": USER_AGENT },
    redirect: "error",
  });
  if (!getRes.ok) {
    throw new Error(`Failed to download Connector package from ${downloadUrl} (HTTP ${getRes.status}).`);
  }
  const contentType = (getRes.headers.get("content-type") || "").toLowerCase();
  if (!contentType.includes("zip") && !contentType.includes("octet-stream")) {
    throw new Error(`Unexpected content-type from ${downloadUrl}: ${contentType || "none"}.`);
  }
  const bytes = Buffer.from(await getRes.arrayBuffer());
  if (bytes.length < 10_000) {
    throw new Error("Downloaded Connector archive is unexpectedly small.");
  }

  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const stageDir = fs.mkdtempSync(path.join(cacheDir, "stage-"));
  const zipPath = path.join(stageDir, "connector.zip");
  const extractDir = path.join(stageDir, "extracted");
  try {
    fs.writeFileSync(zipPath, bytes, { mode: 0o600 });
    extractZipSafely({ python, zipPath, destDir: extractDir });
    const extractedKit = path.join(extractDir, "deskbot-worker");
    const checkPath = path.join(extractedKit, platformInfo.installerRel);
    if (!fs.existsSync(checkPath)) {
      throw new Error(`Official Connector archive is missing ${platformInfo.installerRel}.`);
    }
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.renameSync(extractDir, targetDir);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  return { kitDir: kitRoot, connectorVersion, connectorCommit, cached: false };
}

export function buildPowerShellCommand(installerPath, options) {
  const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;
  const parts = ["&", literal(installerPath)];
  for (const [name, value] of options) {
    parts.push(`-${name}`);
    if (Array.isArray(value)) {
      parts.push(`@(${value.map(literal).join(",")})`);
    } else if (typeof value === "string") {
      parts.push(literal(value));
    } else if (value !== true) {
      throw new Error(`Invalid PowerShell switch value for -${name}`);
    }
  }
  return [
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    `${parts.join(" ")}; if (-not $?) { exit 1 }`,
  ];
}

export function parseModelSpec(rawSpecs, selectedTools) {
  const entries = [];
  for (const raw of rawSpecs || []) {
    for (const part of String(raw).split(",")) {
      const trimmed = part.trim();
      if (trimmed) entries.push(trimmed);
    }
  }
  const map = {};
  if (entries.length === 0) return map;

  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq > 0) {
      const tool = entry.slice(0, eq).trim().toLowerCase();
      const model = entry.slice(eq + 1).trim();
      if (!TOOL_PATTERN.test(tool)) throw new Error(`Invalid tool name in --model: "${tool}".`);
      if (!MODEL_ID_PATTERN.test(model)) throw new Error(`Invalid model identifier for ${tool}: "${model}".`);
      if (selectedTools && !selectedTools.includes(tool)) {
        throw new Error(`--model names "${tool}", which is not in --tools (${selectedTools.join(", ")}).`);
      }
      map[tool] = model;
    } else {
      if (!MODEL_ID_PATTERN.test(entry)) throw new Error(`Invalid model identifier in --model: "${entry}".`);
      if (!selectedTools || selectedTools.length !== 1) {
        throw new Error(`When connecting multiple tools, qualify each model as tool=provider/model (got "${entry}").`);
      }
      map[selectedTools[0]] = entry;
    }
  }
  return map;
}

export function parseModelLines(rawText, limit = MAX_LISTED_MODELS) {
  const seen = new Set();
  const all = [];
  for (const rawLine of String(rawText || "").split(/\r?\n/)) {
    const cleaned = rawLine.replace(/\x1b\[[0-9;]*m/g, "").trim();
    if (!cleaned || /^[-─┌└│=#*]/.test(cleaned)) continue;
    const token = cleaned.split(/\s+/)[0];
    if (!token || !MODEL_ID_PATTERN.test(token)) continue;
    if (/^(model|models|id|name|available|provider|usage|default|status|error|warning)$/i.test(token)) continue;
    if (!seen.has(token)) {
      seen.add(token);
      all.push(token);
    }
  }
  return {
    availableModels: all.slice(0, limit),
    totalModels: all.length,
  };
}

export function discoverToolModels(tool, toolInfo, { homedir = os.homedir() } = {}) {
  const exe = toolInfo?.executable || tool;
  let defaultModel = null;
  let availableModels = [];
  let totalModels = 0;

  try {
    if (tool === "opencode") {
      const cfgRes = spawnSync(exe, ["debug", "config"], { encoding: "utf8", timeout: 4000, windowsHide: true });
      if (cfgRes.status === 0 && cfgRes.stdout) {
        try {
          const cfg = JSON.parse(cfgRes.stdout);
          if (typeof cfg?.model === "string" && MODEL_ID_PATTERN.test(cfg.model.trim())) {
            defaultModel = cfg.model.trim();
          }
        } catch {
          // Ignore non-JSON debug output
        }
      }
      const listRes = spawnSync(exe, ["models"], { encoding: "utf8", timeout: 5000, windowsHide: true });
      if (listRes.status === 0 && listRes.stdout) {
        ({ availableModels, totalModels } = parseModelLines(listRes.stdout));
      }
    } else if (tool === "codex") {
      const cfgPath = path.join(homedir, ".codex", "config.toml");
      if (fs.existsSync(cfgPath)) {
        const text = fs.readFileSync(cfgPath, "utf8");
        const m = text.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
        if (m?.[1] && MODEL_ID_PATTERN.test(m[1].trim())) {
          const raw = m[1].trim();
          defaultModel = raw.includes("/") ? raw : `openai/${raw}`;
        }
      }
    } else if (tool === "cursor") {
      const listRes = spawnSync(exe, ["models"], { encoding: "utf8", timeout: 5000, windowsHide: true });
      if (listRes.status === 0 && listRes.stdout) {
        ({ availableModels, totalModels } = parseModelLines(listRes.stdout));
      }
    } else if (tool === "openclaw") {
      const listRes = spawnSync(exe, ["models", "--json"], { encoding: "utf8", timeout: 5000, windowsHide: true });
      if (listRes.status === 0 && listRes.stdout) {
        try {
          const parsed = JSON.parse(listRes.stdout);
          const candidateDefault = parsed?.defaultModel || parsed?.default || parsed?.primary;
          if (typeof candidateDefault === "string" && MODEL_ID_PATTERN.test(candidateDefault.trim())) {
            defaultModel = candidateDefault.trim();
          }
          const rawList = Array.isArray(parsed?.models)
            ? parsed.models.map((item) => (typeof item === "string" ? item : item?.id || item?.model || ""))
            : [];
          ({ availableModels, totalModels } = parseModelLines(rawList.join("\n")));
        } catch {
          // Ignore unexpected JSON shape
        }
      }
    } else if (tool === "qoder") {
      const listRes = spawnSync(exe, ["--list-models"], { encoding: "utf8", timeout: 5000, windowsHide: true });
      if (listRes.status === 0 && listRes.stdout) {
        ({ availableModels, totalModels } = parseModelLines(listRes.stdout));
      }
    } else if (tool === "claude") {
      availableModels = ["default", "sonnet", "opus", "haiku"];
      totalModels = availableModels.length;
    }
  } catch {
    // Best-effort local inspection; never block tool discovery
  }

  return {
    defaultModel,
    availableModels,
    totalModels,
  };
}

export function applyPinnedWorkerModels(installRoot, modelMap) {
  const updated = [];
  for (const [tool, model] of Object.entries(modelMap || {})) {
    const workerConfigPath = path.join(installRoot, "workers", tool, "worker.json");
    if (!fs.existsSync(workerConfigPath)) continue;
    const payload = JSON.parse(fs.readFileSync(workerConfigPath, "utf8"));
    if (!payload.driver || typeof payload.driver !== "object") continue;
    if (payload.driver.model !== model) {
      payload.driver.model = model;
      fs.writeFileSync(workerConfigPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      updated.push(tool);
    }
  }
  return updated;
}

export function detectLocalTools({ python, kitDir, platformInfo }) {
  let res;
  if (platformInfo.id === "macos") {
    const installer = path.join(kitDir, "scripts", "install-deskbot-fleet.py");
    res = spawnSync(python.cmd, [...python.prefix, installer, "--list-tools"], {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
  } else if (platformInfo.id === "windows") {
    const installer = path.join(kitDir, "scripts", "install-deskbot-fleet.ps1");
    const [psCmd, ...psArgs] = buildPowerShellCommand(installer, [["ListTools", true]]);
    res = spawnSync(psCmd, psArgs, { encoding: "utf8", timeout: 30_000, windowsHide: true });
  } else {
    throw new Error(`Unsupported platform: ${platformInfo.label}`);
  }
  if (res.status !== 0) {
    throw new Error(`Local tool detection failed: ${(res.stderr || res.stdout || "unknown error").trim()}`);
  }
  const stdout = (res.stdout || "").trim();
  const jsonLine = stdout.split(/\r?\n/).reverse().find((line) => line.trim().startsWith("{"));
  if (!jsonLine) {
    throw new Error("Local tool detection returned no JSON payload.");
  }
  const parsed = JSON.parse(jsonLine);
  const tools = parsed?.tools && typeof parsed.tools === "object" ? parsed.tools : {};
  return tools;
}

export function hasValidRuntimeCredential({ installRoot, tool, origin, edgeMode }) {
  const tokenPath = path.join(installRoot, "workers", tool, `runtime-${edgeMode}.json`);
  if (!fs.existsSync(tokenPath)) return false;
  try {
    const stat = fs.lstatSync(tokenPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const data = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
    const savedToken = typeof data?.runtimeToken === "string" ? data.runtimeToken.trim() : "";
    const savedOrigin = typeof data?.baseUrl === "string" ? normalizeOrigin(data.baseUrl) : "";
    const savedEdge = typeof data?.edgeMode === "string" ? data.edgeMode.trim() : "";
    return Boolean(savedToken && savedOrigin === origin && savedEdge === edgeMode);
  } catch {
    return false;
  }
}

export function readConnectorReleaseVersion(kitDir, fallback = "gn08.2.0") {
  try {
    const pyPath = path.join(kitDir, "scripts", "install-deskbot-fleet.py");
    if (fs.existsSync(pyPath)) {
      const m = fs.readFileSync(pyPath, "utf8").match(/INSTALLER_VERSION\s*=\s*["']([^"']+)["']/);
      if (m?.[1]) return m[1];
    }
    const psPath = path.join(kitDir, "scripts", "install-deskbot-fleet.ps1");
    if (fs.existsSync(psPath)) {
      const m = fs.readFileSync(psPath, "utf8").match(/\$installerVersion\s*=\s*["']([^"']+)["']/);
      if (m?.[1]) return m[1];
    }
  } catch {
    // Fall back to header version
  }
  return fallback;
}

export function buildTempWorkerConfig({
  installRoot,
  tool,
  toolInfo,
  computerAlias,
  workspace,
  origin,
  edgeMode,
  startup,
  pinnedModel = null,
  installerVersion = "gn08.2.0",
}) {
  const label = TOOL_LABELS[tool] || (tool.charAt(0).toUpperCase() + tool.slice(1));
  const botAlias = `${computerAlias} ${label}`.slice(0, 60);
  const workerDir = path.join(installRoot, "workers", tool);
  const preset = GENERIC_CLI_PRESETS[tool];
  const driver = preset
    ? { type: "generic-cli", preset, executable: toolInfo?.executable || tool, runner: "direct" }
    : { type: toolInfo?.type || tool, executable: toolInfo?.executable || tool, runner: "direct" };
  if (pinnedModel) {
    driver.model = pinnedModel;
  }

  return {
    schemaVersion: 1,
    edgeMode,
    baseUrl: origin,
    alias: botAlias,
    workspace,
    tokenFile: path.join(workerDir, `runtime-${edgeMode}.json`),
    logFile: path.join(workerDir, "worker.log"),
    statusFile: path.join(workerDir, "status.json"),
    profile: {
      placement: "local_device",
      deviceLabel: null,
      purposeTags: [],
      cloudProvider: null,
      cloudRegion: null,
    },
    enrollment: {
      adapterSelection: "explicit",
      startupMode: startup ? "current_user_sign_in" : "manual",
      installerVersion,
      supervisor: {
        id: `supervisor_${crypto.randomBytes(16).toString("hex")}`,
        alias: computerAlias,
        version: installerVersion,
      },
    },
    driver,
    polling: {
      peerWindowSeconds: 3,
      botTimeoutSeconds: 3600,
      idleSeconds: 8,
      maximumBackoffSeconds: 60,
    },
  };
}

export function pairToolPrivately({
  python,
  kitDir,
  installRoot,
  tool,
  toolInfo,
  computerAlias,
  workspace,
  origin,
  edgeMode,
  code,
  startup,
  connectorVersion,
  repairInvalidCredentials = false,
}) {
  if (!/^pair_[A-Za-z0-9_-]{20,}$/.test(code)) {
    throw new Error(`Invalid pairing code format returned for ${tool}.`);
  }
  const workerDir = path.join(installRoot, "workers", tool);
  fs.mkdirSync(workerDir, { recursive: true, mode: 0o700 });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "deskfleet-pair-"));
  if (os.platform() !== "win32") {
    try {
      fs.chmodSync(tempDir, 0o700);
    } catch {
      // Best-effort POSIX permissions
    }
  }
  const tempConfigPath = path.join(tempDir, "worker.json");
  const workerScript = path.join(kitDir, "agents", "deskbot_worker.py");
  const resolvedConnectorVersion =
    connectorVersion && /^gn\d+\.\d+/.test(connectorVersion)
      ? connectorVersion
      : readConnectorReleaseVersion(kitDir);
  const config = buildTempWorkerConfig({
    installRoot,
    tool,
    toolInfo,
    computerAlias,
    workspace,
    origin,
    edgeMode,
    startup,
    installerVersion: resolvedConnectorVersion,
  });

  try {
    fs.writeFileSync(tempConfigPath, JSON.stringify(config, null, 2), { mode: 0o600 });
    const args = [...python.prefix, workerScript, "--config", tempConfigPath, "pair"];
    if (repairInvalidCredentials) args.push("--replace-invalid");
    const env = { ...process.env, DESKBOT_PAIRING_CODE: code };
    const res = spawnSync(python.cmd, args, {
      encoding: "utf8",
      env,
      timeout: 60_000,
      windowsHide: true,
    });
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || "pairing failed").trim().replaceAll(code, "[redacted]");
      throw new Error(`Failed to pair ${tool} (${config.alias}): ${detail}`);
    }
    return { tool, alias: config.alias, tokenFile: config.tokenFile };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export function openBrowser(url, platform = os.platform()) {
  try {
    if (platform === "darwin") {
      const child = spawn("open", [url], { stdio: "ignore", detached: true });
      child.unref();
      return true;
    }
    if (platform === "win32") {
      const child = spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true, windowsHide: true });
      child.unref();
      return true;
    }
    const child = spawn("xdg-open", [url], { stdio: "ignore", detached: true });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function runDeviceConnect({
  origin,
  endpoints,
  alias,
  tools,
  printUrl = false,
  timeoutSeconds = 900,
  fetchImpl = fetch,
  openBrowserImpl = openBrowser,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = console.log,
}) {
  const startUrl = `${origin}${endpoints.deviceStart}`;
  const startRes = await fetchImpl(startUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({ kind: "local-worker", alias, tools }),
    redirect: "error",
  });
  const startData = await startRes.json().catch(() => null);
  if (!startRes.ok || !startData?.deviceCode || !startData?.userCode || !startData?.verificationUrl) {
    throw new Error(startData?.error?.message || `Could not start device authorization (HTTP ${startRes.status}).`);
  }

  const { deviceCode, userCode, verificationUrl } = startData;
  const intervalMs = Math.max(2000, Math.min(10000, Number(startData.intervalSeconds || 3) * 1000));

  log("");
  log(`Approve this connection in your browser (code ${userCode}):`);
  log(`  ${verificationUrl}`);
  log("");
  if (!printUrl) {
    const opened = openBrowserImpl(verificationUrl);
    if (opened) {
      log("Opened approval link in the default browser. Waiting for 1-click approval...");
    } else {
      log("Open the link above in a browser to approve. Waiting for approval...");
    }
  } else {
    log("Waiting for approval at the link above...");
  }

  const deadline = Date.now() + timeoutSeconds * 1000;
  const statusUrl = `${origin}${endpoints.deviceStatus}`;
  let approved = false;

  while (Date.now() < deadline) {
    await sleepImpl(intervalMs);
    let statusRes;
    try {
      statusRes = await fetchImpl(statusUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": USER_AGENT,
        },
        body: JSON.stringify({ deviceCode }),
        redirect: "error",
      });
    } catch {
      continue;
    }
    const statusData = await statusRes.json().catch(() => null);
    if (!statusRes.ok) {
      if (statusRes.status >= 400 && statusRes.status < 500 && statusRes.status !== 429) {
        throw new Error(statusData?.error?.message || `Device authorization stopped (HTTP ${statusRes.status}).`);
      }
      continue;
    }
    if (statusData?.status === "approved") {
      approved = true;
      break;
    }
    if (statusData?.status === "expired") {
      throw new Error("The browser approval link expired before it was approved. Run `npx deskfleet@latest init` again.");
    }
    if (statusData?.status === "consumed") {
      throw new Error("This approval link was already claimed.");
    }
  }

  if (!approved) {
    throw new Error(`Timed out after ${timeoutSeconds}s waiting for browser approval.`);
  }

  const codesUrl = `${origin}${endpoints.deviceCodes}`;
  const codesRes = await fetchImpl(codesUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({ deviceCode }),
    redirect: "error",
  });
  const codesData = await codesRes.json().catch(() => null);
  if (!codesRes.ok || !Array.isArray(codesData?.pairings) || codesData.pairings.length === 0) {
    throw new Error(codesData?.error?.message || `Could not claim one-time pairing codes (HTTP ${codesRes.status}).`);
  }

  return {
    userCode,
    verificationUrl,
    alias: codesData.alias || alias,
    pairings: codesData.pairings,
  };
}

export function runOfficialInstaller({
  python,
  kitDir,
  platformInfo,
  workspace,
  alias,
  installRoot,
  origin,
  edgeMode,
  tools,
  startup,
  checkOnly = false,
  repairInvalidCredentials = false,
  quiet = false,
}) {
  let cmd;
  let args;
  if (platformInfo.id === "macos") {
    const installer = path.join(kitDir, "scripts", "install-deskbot-fleet.py");
    cmd = python.cmd;
    args = [
      ...python.prefix,
      installer,
      "--workspace", workspace,
      "--alias", alias,
      "--base-url", origin,
      "--edge-mode", edgeMode,
      "--install-root", installRoot,
      "--driver", ...tools,
      "--approve-adapters",
      startup ? "--approve-startup" : "--no-startup",
    ];
    if (checkOnly) args.push("--check");
    if (repairInvalidCredentials) args.push("--repair-invalid-credentials");
  } else if (platformInfo.id === "windows") {
    const installer = path.join(kitDir, "scripts", "install-deskbot-fleet.ps1");
    const options = [
      ["Workspace", workspace],
      ["Alias", alias],
      ["BaseUrl", origin],
      ["EdgeMode", edgeMode],
      ["InstallRoot", installRoot],
      ["Driver", tools],
      ["ApproveAdapters", true],
      [startup ? "ApproveStartup" : "NoStartup", true],
    ];
    if (checkOnly) options.push(["Check", true]);
    if (repairInvalidCredentials) options.push(["RepairInvalidCredentials", true]);
    [cmd, ...args] = buildPowerShellCommand(installer, options);
  } else {
    throw new Error(`Unsupported platform: ${platformInfo.label}`);
  }

  const res = spawnSync(cmd, args, {
    stdio: quiet ? "pipe" : "inherit",
    encoding: quiet ? "utf8" : undefined,
    windowsHide: true,
  });
  if (res.status !== 0) {
    const detail = quiet ? (res.stderr || res.stdout || "").trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" ") : "";
    throw new Error(
      checkOnly
        ? (detail || `Connector preflight check failed (exit ${res.status ?? 1}). No pairing code was requested.`)
        : `Official Connector installer exited with status ${res.status ?? 1}.`,
    );
  }
}

async function promptInteractiveChoices({ detectedTools, flags }) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const names = Object.keys(detectedTools);
    let selectedTools = flags.tools;
    if (!selectedTools) {
      console.log("\nDetected local coding tools:");
      names.forEach((name, idx) => {
        console.log(`  [${idx + 1}] ${name} (${detectedTools[name].executable || "detected"})`);
      });
      console.log("");
      const answer = (
        await rl.question(`Select tools (numbers, names, or "all") [all]: `)
      ).trim();
      if (!answer || answer.toLowerCase() === "all") {
        selectedTools = names;
      } else {
        const mapped = answer.split(",").map((part) => {
          const t = part.trim();
          const idx = Number(t);
          if (Number.isInteger(idx) && idx >= 1 && idx <= names.length) return names[idx - 1];
          return t;
        });
        selectedTools = normalizeToolList(mapped);
      }
    }

    let workspace = flags.workspace;
    let allowWorkspaceInit = false;
    if (!workspace) {
      const autoWs = resolveGitWorkspace(process.cwd());
      if (autoWs.ok) {
        const answer = (await rl.question(`Local workspace [${autoWs.root}]: `)).trim();
        workspace = answer || autoWs.root;
      } else {
        const fallbackWs = defaultWorkspaceDir();
        const answer = (
          await rl.question(`Local workspace (Enter to use ${fallbackWs}, no GitHub needed): `)
        ).trim();
        workspace = answer || fallbackWs;
        if (!answer) {
          allowWorkspaceInit = true;
        }
      }
      if (!allowWorkspaceInit) {
        const checkWs = resolveGitWorkspace(expandHome(workspace));
        if (!checkWs.ok) {
          const initAns = (
            await rl.question(`"${workspace}" is not a Git workspace yet. Initialize a local folder there (no GitHub needed)? [Y/n]: `)
          ).trim().toLowerCase();
          if (!initAns || initAns === "y" || initAns === "yes") {
            allowWorkspaceInit = true;
          }
        }
      }
    }

    let alias = flags.alias;
    if (!alias) {
      const def = defaultAlias();
      const answer = (await rl.question(`Computer alias shown in Deskfleet [${def}]: `)).trim();
      alias = (answer || def).replace(/\s+/g, " ").trim();
    }

    let startup = flags.startup;
    if (startup === null) {
      const answer = (await rl.question("Start the Deskfleet Connector automatically at sign-in? [y/N]: ")).trim().toLowerCase();
      startup = answer === "y" || answer === "yes";
    }

    return { selectedTools, workspace, allowWorkspaceInit, alias, startup };
  } finally {
    rl.close();
  }
}

async function promptConfirmReadyTools(readyTools) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (
      await rl.question(`\nContinue connecting the ready tool(s) (${readyTools.join(", ")})? [Y/n]: `)
    ).trim().toLowerCase();
    return !answer || answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

export function formatMcpSetupGuide({
  mcpUrl = DEFAULT_MCP_URL,
  origin = DEFAULT_ORIGIN,
  allowUnboundCalls = false,
} = {}) {
  const claudeCmd = `claude mcp add -s user --transport http deskfleet ${mcpUrl}`;
  const codebuddyCmd = `codebuddy mcp add -s user --transport http deskfleet ${mcpUrl} -H "Authorization: Bearer \${DESKFLEET_TOKEN}"`;
  const codebuddyHeadless = `codebuddy -p --allowedTools "mcp__deskfleet__*" "DeferExecuteTool" -- "<prompt>"`;
  const unboundLine = allowUnboundCalls
    ? '    * Check "Allow unbound Calls" before clicking "Approve access" (required to run Calls without connecting GitHub first).'
    : '    * Leave "Allow unbound Calls" unchecked for GitHub pull-request reviews only.';
  return [
    `\nDeskfleet MCP endpoint: ${mcpUrl}`,
    `  - Claude Code: ${claudeCmd}`,
    `  - WorkBuddy AI Desktop: install the official "deskfleet" plugin (separate from CodeBuddy CLI's ~/.codebuddy/.mcp.json) and connect ${mcpUrl} (streamable HTTP).`,
    `  - CodeBuddy CLI (no built-in OAuth browser loop yet):`,
    `    * Mint a token in ${origin} (Account -> Automation tokens), export DESKFLEET_TOKEN in your shell, then run:`,
    `      ${codebuddyCmd}`,
    `    * Using \${DESKFLEET_TOKEN} avoids hardcoding a static token in ~/.codebuddy/.mcp.json.`,
    `    * Headless mode (codebuddy -p): ${codebuddyHeadless}`,
    `  - Cursor / Antigravity / Windsurf: add remote HTTP MCP URL ${mcpUrl} (OAuth sign-in)`,
    `  - On the browser approval page:`,
    unboundLine,
    `    * Within 10 minutes of your email code, approval takes 1 click; if expired (or signed in with Google/GitHub), click "Verify with email code" on that page and it returns right back to Approve.`,
    `  - Non-OAuth / CI clients: mint a token in ${origin} (Account -> Automation tokens)`,
    `  - Re-run anytime later: npx deskfleet@latest mcp`,
  ].join("\n");
}

function findExecutableOnPath(name) {
  const cmd = os.platform() === "win32" ? "where" : "which";
  const res = spawnSync(cmd, [name], { encoding: "utf8", timeout: 5_000, windowsHide: true });
  if (res.status === 0) {
    const first = (res.stdout || "").split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (first) return first;
  }
  return null;
}

function findClaudeExecutable(detectedTools = null) {
  if (detectedTools && detectedTools.claude && detectedTools.claude.executable) {
    return detectedTools.claude.executable;
  }
  return findExecutableOnPath("claude");
}

function findCodeBuddyExecutable(detectedTools = null) {
  if (detectedTools && detectedTools.workbuddy && detectedTools.workbuddy.executable) {
    return detectedTools.workbuddy.executable;
  }
  return findExecutableOnPath("codebuddy");
}

export async function runMcpSetup(flags = {}, deps = {}) {
  const origin = flags.baseUrl || DEFAULT_ORIGIN;
  const mcpUrl = deps.mcpUrl || DEFAULT_MCP_URL;
  const isInteractive =
    deps.interactive !== undefined
      ? Boolean(deps.interactive)
      : Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const log = deps.log || console.log;
  const claudeExe =
    deps.claudeExecutable !== undefined
      ? deps.claudeExecutable
      : findClaudeExecutable(deps.detectedTools || null);
  const codebuddyExe =
    deps.codebuddyExecutable !== undefined
      ? deps.codebuddyExecutable
      : findCodeBuddyExecutable(deps.detectedTools || null);

  let allowUnboundCalls = flags.unbound;
  if (allowUnboundCalls === null || allowUnboundCalls === undefined) {
    if (isInteractive && !flags.json) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = (
          await rl.question("Use unbound Calls without connecting GitHub now? [y/N]: ")
        ).trim().toLowerCase();
        allowUnboundCalls = answer === "y" || answer === "yes";
      } finally {
        rl.close();
      }
    } else {
      allowUnboundCalls = false;
    }
  }

  const claudeAddCommand = `claude mcp add -s user --transport http deskfleet ${mcpUrl}`;
  const codebuddyAddCommand = `codebuddy mcp add -s user --transport http deskfleet ${mcpUrl} -H "Authorization: Bearer \${DESKFLEET_TOKEN}"`;
  const codebuddyHeadlessHint = `codebuddy -p --allowedTools "mcp__deskfleet__*" "DeferExecuteTool" -- "<prompt>"`;
  if (flags.json) {
    log(
      JSON.stringify(
        {
          cliVersion: VERSION,
          mcpUrl,
          origin,
          allowUnboundCalls: Boolean(allowUnboundCalls),
          claudeDetected: Boolean(claudeExe),
          claudeAddCommand,
          codebuddyDetected: Boolean(codebuddyExe),
          codebuddyAddCommand,
          codebuddyHeadlessHint,
          workbuddyDesktopNote:
            "WorkBuddy AI Desktop uses its own official deskfleet plugin separately from ~/.codebuddy/.mcp.json.",
          approvalNotes: {
            unboundCallsCheckbox: allowUnboundCalls
              ? 'Check "Allow unbound Calls" before clicking "Approve access".'
              : 'Leave "Allow unbound Calls" unchecked for GitHub pull-request reviews only.',
            freshIdentityWindowMinutes: 10,
            expiredEmailCodeRecovery:
              'Click "Verify with email code" on the OAuth approval page; after entering a new 8-digit code it returns directly to Approve.',
          },
        },
        null,
        2,
      ),
    );
    return 0;
  }

  log(formatMcpSetupGuide({ mcpUrl, origin, allowUnboundCalls: Boolean(allowUnboundCalls) }));

  if (codebuddyExe && isInteractive && !deps.skipRegisterPrompt) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let registerCb = false;
    try {
      const ans = (
        await rl.question('\nRegister Deskfleet MCP in CodeBuddy CLI using ${DESKFLEET_TOKEN}? [y/N]: ')
      ).trim().toLowerCase();
      registerCb = ans === "y" || ans === "yes";
    } finally {
      rl.close();
    }
    if (registerCb) {
      const res = spawnSync(
        codebuddyExe,
        ["mcp", "add", "-s", "user", "--transport", "http", "deskfleet", mcpUrl, "-H", "Authorization: Bearer ${DESKFLEET_TOKEN}"],
        { stdio: "inherit", windowsHide: true },
      );
      if (res.status === 0) {
        log("\nRegistered Deskfleet MCP in CodeBuddy CLI using ${DESKFLEET_TOKEN}. Set DESKFLEET_TOKEN in your shell before running codebuddy (WorkBuddy AI Desktop is configured separately via its official plugin).");
      } else {
        log(`\nCould not register automatically in CodeBuddy CLI (exit ${res.status ?? 1}). Run manually:\n  ${codebuddyAddCommand}`);
      }
    }
  }

  if (claudeExe && isInteractive && !deps.skipRegisterPrompt) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let register = false;
    try {
      const ans = (
        await rl.question('\nRegister Deskfleet MCP in Claude Code now ("claude mcp add ...")? [y/N]: ')
      ).trim().toLowerCase();
      register = ans === "y" || ans === "yes";
    } finally {
      rl.close();
    }
    if (register) {
      const res = spawnSync(
        claudeExe,
        ["mcp", "add", "-s", "user", "--transport", "http", "deskfleet", mcpUrl],
        { stdio: "inherit", windowsHide: true },
      );
      if (res.status === 0) {
        log("\nRegistered Deskfleet MCP in Claude Code. Open Claude Code and approve Deskfleet OAuth to start calling bots.");
      } else {
        log(`\nCould not register automatically (exit ${res.status ?? 1}). Run manually:\n  ${claudeAddCommand}`);
      }
    }
  }

  return 0;
}

async function promptOptionalMcpFollowUp({ origin, detectedTools, flags }) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let setupMcp = false;
  try {
    const answer = (
      await rl.question(
        `\nAlso set up Deskfleet MCP (${DEFAULT_MCP_URL}) so your IDE/CLI can call these bots? [y/N]: `,
      )
    ).trim().toLowerCase();
    setupMcp = answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
  if (!setupMcp) {
    console.log(`Tip: You can connect Deskfleet MCP anytime later with \`npx deskfleet@latest mcp\`.`);
    return;
  }
  await runMcpSetup(
    { baseUrl: origin, unbound: flags.unbound, json: false },
    { detectedTools, interactive: true },
  );
}

export async function runDoctor(flags, deps = {}) {
  const platformInfo = detectPlatform();
  const gitVersion = hasGit();
  const python = findPython311();
  const origin = flags.baseUrl || DEFAULT_ORIGIN;
  const installRoot = flags.installRoot ? path.resolve(flags.installRoot) : defaultInstallRoot();
  const fetchImpl = deps.fetchImpl || fetch;

  let discovery = null;
  let discoveryError = null;
  try {
    discovery = await fetchDiscovery(origin, fetchImpl);
  } catch (err) {
    discoveryError = err instanceof Error ? err.message : String(err);
  }

  const fleetFile = path.join(installRoot, "fleet.json");
  const hasFleet = fs.existsSync(fleetFile);

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          cliVersion: VERSION,
          platform: platformInfo.id,
          node: process.version,
          git: gitVersion,
          python: python ? python.version : null,
          origin,
          discoveryOk: Boolean(discovery),
          deviceConnectSupported: Boolean(discovery?.endpoints?.deviceCodes),
          discoveryError,
          installRoot,
          existingFleetConfig: hasFleet,
        },
        null,
        2,
      ),
    );
    return discovery && gitVersion && python ? 0 : 1;
  }

  console.log(`Deskfleet CLI v${VERSION} — Environment check (${platformInfo.label}, Node ${process.version})`);
  console.log(`  git:        ${gitVersion ? `ok (${gitVersion})` : "missing (install Git first)"}`);
  console.log(`  python:     ${python ? `ok (Python ${python.version} via ${python.cmd})` : "missing (Python 3.11+ required)"}`);
  console.log(`  app:        ${origin}`);
  console.log(
    `  discovery:  ${discovery ? `ok (${discovery.protocol}, 1-click connect ready)` : `failed (${discoveryError})`}`,
  );
  console.log(`  installDir: ${installRoot} (${hasFleet ? "existing fleet.json found" : "not configured yet"})`);
  console.log(`  guide:      ${DEFAULT_SITE}/guides/getting-started`);
  return discovery && gitVersion && python ? 0 : 1;
}

export async function runInit(flags) {
  const platformInfo = detectPlatform();
  const origin = flags.baseUrl || DEFAULT_ORIGIN;
  const edgeMode = flags.edgeMode || DEFAULT_EDGE_MODE;
  const installRoot = flags.installRoot ? path.resolve(flags.installRoot) : defaultInstallRoot();

  if (!platformInfo.downloadPath) {
    console.error(
      `Deskfleet CLI v${VERSION}: packaged one-click Connectors currently support macOS and Windows.\n` +
        `On ${platformInfo.label}, see ${DEFAULT_SITE}/guides/agent-setup.`,
    );
    return 1;
  }

  const gitVersion = hasGit();
  if (!gitVersion) {
    throw new Error("Git is required by the Deskfleet Connector. Install Git and retry.");
  }
  const python = findPython311();
  if (!python) {
    throw new Error("Python 3.11 or newer is required by the Deskfleet Connector. Install Python 3.11+ and retry.");
  }

  // 1. Verify live Connector discovery & fetch/cache official signed Connector kit
  const discovery = await fetchDiscovery(origin);
  const kit = await ensureConnectorKit({
    origin,
    platformInfo,
    python,
    log: flags.listTools ? () => {} : console.log,
  });

  // 2. Local CLI discovery (read-only, zero network calls)
  const detectedTools = detectLocalTools({ python, kitDir: kit.kitDir, platformInfo });
  const detectedNames = Object.keys(detectedTools);

  if (flags.listTools) {
    const enrichedTools = {};
    for (const [name, info] of Object.entries(detectedTools)) {
      enrichedTools[name] = {
        ...info,
        ...discoverToolModels(name, info),
      };
    }
    console.log(
      JSON.stringify(
        {
          platform: platformInfo.id,
          connectorVersion: kit.connectorVersion,
          installRoot,
          tools: enrichedTools,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (detectedNames.length === 0) {
    throw new Error(
      "No supported local coding CLI was detected (checked claude, codex, cursor, opencode, openclaw, cline, qoder, dsh, copilot, gemini, agy, workbuddy).\n" +
        "Install and sign in to at least one local coding CLI, then re-run `npx deskfleet@latest init`.",
    );
  }

  // --print-url is explicitly non-interactive (IDE chatbox mode), even when the IDE allocates a PTY.
  const isInteractive = !flags.printUrl && Boolean(process.stdin.isTTY && process.stdout.isTTY);

  // Never silently enroll tools in non-interactive / IDE chatbox mode without explicit --tools
  if (!isInteractive && !flags.tools) {
    console.log(
      JSON.stringify(
        {
          needsToolSelection: true,
          detectedTools: detectedNames,
          message:
            "Ask the owner which detected tools to connect and whether to start at sign-in, then re-run with --tools <comma-list> --no-startup (or --startup) --print-url.",
        },
        null,
        2,
      ),
    );
    return 2;
  }

  let selectedTools;
  let workspaceInput;
  let allowWorkspaceInit = false;
  let alias;
  let startup;

  if (isInteractive && (!flags.tools || !flags.workspace || !flags.alias || flags.startup === null)) {
    const choices = await promptInteractiveChoices({ detectedTools, flags });
    selectedTools = choices.selectedTools;
    workspaceInput = choices.workspace;
    allowWorkspaceInit = choices.allowWorkspaceInit;
    alias = choices.alias;
    startup = choices.startup;
  } else {
    selectedTools = flags.tools;
    if (flags.workspace) {
      workspaceInput = flags.workspace;
    } else {
      const cwdWs = resolveGitWorkspace(process.cwd());
      if (cwdWs.ok) {
        workspaceInput = cwdWs.root;
      } else {
        workspaceInput = defaultWorkspaceDir();
        allowWorkspaceInit = true;
      }
    }
    alias = flags.alias || defaultAlias();
    startup = flags.startup === true;
  }

  if (!selectedTools || selectedTools.length === 0) {
    throw new Error("No coding tools selected. Nothing was changed.");
  }
  const missing = selectedTools.filter((t) => !Object.hasOwn(detectedTools, t));
  if (missing.length > 0) {
    throw new Error(
      `Selected tool(s) not detected on this computer: ${missing.join(", ")}. Detected: ${detectedNames.join(", ")}.`,
    );
  }
  if (alias.length < 2 || alias.length > 60) {
    throw new Error("Computer alias must be 2 to 60 characters.");
  }

  const ws = ensureLocalGitWorkspace(workspaceInput, { allowInit: allowWorkspaceInit });
  if (!ws.ok) {
    throw new Error(`${ws.reason}\nPass --workspace <path> or re-run interactively to create ${defaultWorkspaceDir()}.`);
  }
  const workspace = ws.root;
  if (ws.initialized) {
    console.log(`Initialized local workspace at ${workspace} (no GitHub account required).`);
  }
  if (installRoot === workspace || installRoot.startsWith(workspace + path.sep)) {
    throw new Error("The protected Connector folder (--install-root) must be outside the repository workspace.");
  }

  const pinnedModels = parseModelSpec(flags.models, selectedTools);

  console.log(`\nDeskfleet CLI v${VERSION} — ${platformInfo.label} setup`);
  console.log(`  Account origin: ${origin}`);
  console.log(`  Computer alias: ${alias}`);
  console.log(`  Workspace:      ${workspace}`);
  console.log(`  Selected tools: ${selectedTools.join(", ")}`);
  if (Object.keys(pinnedModels).length > 0) {
    console.log(
      `  Working models: ${Object.entries(pinnedModels).map(([t, m]) => `${t}=${m}`).join(", ")}`,
    );
  }
  console.log(`  Start at login: ${startup ? "yes" : "no"}`);

  // 3. Official preflight check BEFORE requesting browser approval
  console.log("\nRunning official Connector preflight check...");
  try {
    runOfficialInstaller({
      python,
      kitDir: kit.kitDir,
      platformInfo,
      workspace,
      alias,
      installRoot,
      origin,
      edgeMode,
      tools: selectedTools,
      startup,
      checkOnly: true,
      repairInvalidCredentials: flags.repairInvalidCredentials,
    });
  } catch (batchErr) {
    if (selectedTools.length <= 1) throw batchErr;
    console.log("\nChecking each selected tool individually...");
    const ready = [];
    const notReady = [];
    for (const tool of selectedTools) {
      try {
        runOfficialInstaller({
          python,
          kitDir: kit.kitDir,
          platformInfo,
          workspace,
          alias,
          installRoot,
          origin,
          edgeMode,
          tools: [tool],
          startup,
          checkOnly: true,
          repairInvalidCredentials: flags.repairInvalidCredentials,
          quiet: true,
        });
        ready.push(tool);
      } catch (toolErr) {
        notReady.push({ tool, reason: toolErr instanceof Error ? toolErr.message : String(toolErr) });
      }
    }
    if (ready.length > 0) console.log(`  Ready:     ${ready.join(", ")}`);
    for (const item of notReady) {
      console.log(`  Not ready: ${item.tool} — ${item.reason}`);
    }
    if (ready.length === 0) {
      throw new Error("None of the selected tools passed preflight. Sign in to a coding CLI above and retry.");
    }
    if (flags.check) {
      console.log("\nSome selected tools are not ready yet. Re-run with --tools " + ready.join(","));
      return 1;
    }
    if (!isInteractive) {
      throw new Error(`Some selected tools are not ready. Re-run with ready tools: --tools ${ready.join(",")}`);
    }
    const proceed = await promptConfirmReadyTools(ready);
    if (!proceed) {
      console.log("Stopped. No browser approval or pairing occurred.");
      return 0;
    }
    selectedTools = ready;
  }

  if (flags.check) {
    console.log("\nPreflight check passed. No browser approval or pairing occurred (--check).");
    return 0;
  }

  // 4. Separate already-paired tools (reuse valid saved identities) from tools needing pairing
  const toolsToPair = selectedTools.filter(
    (tool) =>
      flags.repairInvalidCredentials ||
      !hasValidRuntimeCredential({ installRoot, tool, origin, edgeMode }),
  );
  const alreadyPaired = selectedTools.filter((tool) => !toolsToPair.includes(tool));
  if (alreadyPaired.length > 0) {
    console.log(`\nReusing existing valid Deskfleet identities for: ${alreadyPaired.join(", ")}`);
  }

  // 5. One-click browser device approval for tools needing pairing
  if (toolsToPair.length > 0) {
    const claimed = await runDeviceConnect({
      origin,
      endpoints: discovery.endpoints,
      alias,
      tools: toolsToPair,
      printUrl: flags.printUrl,
      timeoutSeconds: flags.timeoutSeconds,
    });

    console.log(`\nApproved! Privately pairing ${claimed.pairings.length} local bot(s)...`);
    for (const entry of claimed.pairings) {
      const result = pairToolPrivately({
        python,
        kitDir: kit.kitDir,
        installRoot,
        tool: entry.tool,
        toolInfo: detectedTools[entry.tool],
        computerAlias: alias,
        workspace,
        origin,
        edgeMode,
        code: entry.code,
        startup,
        connectorVersion: kit.connectorVersion,
        repairInvalidCredentials: flags.repairInvalidCredentials,
      });
      console.log(`  Paired ${result.tool} as "${result.alias}".`);
    }
  }

  // 6. Install/update official supervisor service & verify fresh online heartbeats
  console.log("\nInstalling Deskfleet Connector supervisor and verifying online status...");
  runOfficialInstaller({
    python,
    kitDir: kit.kitDir,
    platformInfo,
    workspace,
    alias,
    installRoot,
    origin,
    edgeMode,
    tools: selectedTools,
    startup,
    checkOnly: false,
    repairInvalidCredentials: flags.repairInvalidCredentials,
  });

  // If the owner pinned dedicated working model(s), save driver.model into worker.json and reload once
  // so the Connector's heartbeat and jobs immediately use and declare those exact models.
  const activePinnedModels = Object.fromEntries(
    Object.entries(pinnedModels).filter(([tool]) => selectedTools.includes(tool)),
  );
  const pinnedUpdated = applyPinnedWorkerModels(installRoot, activePinnedModels);
  if (pinnedUpdated.length > 0) {
    console.log(`\nApplying pinned working model(s) for ${pinnedUpdated.join(", ")} and refreshing Connector...`);
    runOfficialInstaller({
      python,
      kitDir: kit.kitDir,
      platformInfo,
      workspace,
      alias,
      installRoot,
      origin,
      edgeMode,
      tools: selectedTools,
      startup,
      checkOnly: false,
      repairInvalidCredentials: flags.repairInvalidCredentials,
    });
  }

  console.log(`\nAll set! Open ${origin}/?view=calls&new=1 to start your first Call.`);
  if (isInteractive && !flags.skipMcp) {
    await promptOptionalMcpFollowUp({ origin, detectedTools, flags });
  } else if (!flags.skipMcp) {
    console.log(
      `MCP endpoint: ${DEFAULT_MCP_URL} (run \`npx deskfleet@latest mcp\` for IDE setup; check "Allow unbound Calls" on the browser approval page if not connecting GitHub yet).`,
    );
  }
  return 0;
}

export async function main(argv) {
  const { command, flags } = parseArgs(argv);
  if (command === "version") {
    console.log(VERSION);
    return 0;
  }
  if (command === "help") {
    printHelp();
    return 0;
  }
  if (command === "doctor") {
    return runDoctor(flags);
  }
  if (command === "mcp") {
    return runMcpSetup(flags);
  }
  if (command === "init") {
    return runInit(flags);
  }
  return 1;
}
