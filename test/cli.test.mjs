import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_MCP_URL,
  VERSION,
  applyPinnedWorkerModels,
  buildPowerShellCommand,
  buildTempWorkerConfig,
  defaultAlias,
  defaultWorkspaceDir,
  ensureLocalGitWorkspace,
  expandHome,
  fetchDiscovery,
  formatMcpSetupGuide,
  hasValidRuntimeCredential,
  normalizeOrigin,
  normalizeToolList,
  parseArgs,
  parseModelLines,
  parseModelSpec,
  runDeviceConnect,
  runMcpSetup,
} from "../src/cli.mjs";

test("parseArgs parses init options cleanly and rejects conflicting startup flags", () => {
  const parsed = parseArgs([
    "init",
    "--tools", "claude,codex,claude",
    "--alias", "Studio Mac",
    "--workspace", "/tmp/repo",
    "--no-startup",
    "--print-url",
    "--timeout", "300",
  ]);
  assert.equal(parsed.command, "init");
  assert.deepEqual(parsed.flags.tools, ["claude", "codex"]);
  assert.equal(parsed.flags.alias, "Studio Mac");
  assert.equal(parsed.flags.workspace, "/tmp/repo");
  assert.equal(parsed.flags.startup, false);
  assert.equal(parsed.flags.printUrl, true);
  assert.equal(parsed.flags.timeoutSeconds, 300);

  assert.throws(
    () => parseArgs(["init", "--startup", "--no-startup"]),
    /Cannot pass both --startup and --no-startup/,
  );
  assert.throws(
    () => parseArgs(["init", "--edge-mode", "sites"]),
    /Unsupported --edge-mode/,
  );
});

test("normalizeOrigin enforces bare https origins (or localhost http)", () => {
  assert.equal(normalizeOrigin("https://app.deskfleet.dev"), "https://app.deskfleet.dev");
  assert.equal(normalizeOrigin("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
  assert.throws(() => normalizeOrigin("http://app.deskfleet.dev"), /must use https/);
  assert.throws(() => normalizeOrigin("https://app.deskfleet.dev/foo"), /bare origin/);
  assert.throws(() => normalizeOrigin("https://user:pass@app.deskfleet.dev"), /bare origin/);
});

test("normalizeToolList deduplicates, lowercases, and enforces max 12", () => {
  assert.deepEqual(normalizeToolList(["Claude, codex", "CLAUDE"]), ["claude", "codex"]);
  assert.throws(() => normalizeToolList(["bad tool!"]), /Invalid coding tool name/);
  assert.throws(
    () => normalizeToolList(["t1,t2,t3,t4,t5,t6,t7,t8,t9,t10,t11,t12,t13"]),
    /at most 12/,
  );
});

test("defaultAlias cleans .local suffix and falls back cleanly", () => {
  assert.equal(defaultAlias("Studio-Mac.local"), "Studio-Mac");
  assert.equal(defaultAlias("x"), "My Computer");
});

test("buildTempWorkerConfig sets exact presets for claude and dsh", () => {
  const claudeCfg = buildTempWorkerConfig({
    installRoot: "/tmp/deskbot",
    tool: "claude",
    toolInfo: { type: "generic-cli", executable: "/usr/local/bin/claude" },
    computerAlias: "Studio Mac",
    workspace: "/tmp/repo",
    origin: "https://app.deskfleet.dev",
    edgeMode: "cloudflare",
    startup: false,
  });
  assert.equal(claudeCfg.alias, "Studio Mac Claude");
  assert.deepEqual(claudeCfg.driver, {
    type: "generic-cli",
    preset: "claude-code",
    executable: "/usr/local/bin/claude",
    runner: "direct",
  });
  assert.equal(claudeCfg.enrollment.startupMode, "manual");
  assert.match(claudeCfg.enrollment.installerVersion, /^gn\d+\.\d+/);

  const dshCfg = buildTempWorkerConfig({
    installRoot: "/tmp/deskbot",
    tool: "dsh",
    toolInfo: { type: "generic-cli", executable: "/usr/local/bin/dsh" },
    computerAlias: "Studio Mac",
    workspace: "/tmp/repo",
    origin: "https://app.deskfleet.dev",
    edgeMode: "cloudflare",
    startup: true,
  });
  assert.equal(dshCfg.driver.preset, "dsh");
  assert.equal(dshCfg.enrollment.startupMode, "current_user_sign_in");

  for (const [tool, expectedLabel, expectedPreset] of [
    ["copilot", "GitHub Copilot", "copilot"],
    ["gemini", "Gemini CLI", "gemini"],
    ["agy", "Antigravity", "agy"],
  ]) {
    const cfg = buildTempWorkerConfig({
      installRoot: "/tmp/deskbot",
      tool,
      toolInfo: { type: "generic-cli", executable: `/usr/local/bin/${tool}` },
      computerAlias: "Studio Mac",
      workspace: "/tmp/repo",
      origin: "https://app.deskfleet.dev",
      edgeMode: "cloudflare",
      startup: false,
    });
    assert.equal(cfg.alias, `Studio Mac ${expectedLabel}`);
    assert.deepEqual(cfg.driver, {
      type: "generic-cli",
      preset: expectedPreset,
      executable: `/usr/local/bin/${tool}`,
      runner: "direct",
    });
  }

  const wbCfg = buildTempWorkerConfig({
    installRoot: "/tmp/deskbot",
    tool: "workbuddy",
    toolInfo: { type: "workbuddy", executable: "/usr/local/bin/codebuddy" },
    computerAlias: "Studio Mac",
    workspace: "/tmp/repo",
    origin: "https://app.deskfleet.dev",
    edgeMode: "cloudflare",
    startup: false,
  });
  assert.equal(wbCfg.alias, "Studio Mac WorkBuddy");
  assert.deepEqual(wbCfg.driver, {
    type: "workbuddy",
    executable: "/usr/local/bin/codebuddy",
    runner: "direct",
  });
});

test("hasValidRuntimeCredential detects matching origin/edge credentials and ignores invalid ones", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deskfleet-cred-test-"));
  try {
    const workerDir = path.join(tmp, "workers", "codex");
    fs.mkdirSync(workerDir, { recursive: true });
    const credPath = path.join(workerDir, "runtime-cloudflare.json");
    assert.equal(
      hasValidRuntimeCredential({ installRoot: tmp, tool: "codex", origin: "https://app.deskfleet.dev", edgeMode: "cloudflare" }),
      false,
    );
    fs.writeFileSync(
      credPath,
      JSON.stringify({
        baseUrl: "https://app.deskfleet.dev",
        edgeMode: "cloudflare",
        runtimeToken: "drt_exampletokenvalue1234567890",
      }),
    );
    assert.equal(
      hasValidRuntimeCredential({ installRoot: tmp, tool: "codex", origin: "https://app.deskfleet.dev", edgeMode: "cloudflare" }),
      true,
    );
    assert.equal(
      hasValidRuntimeCredential({ installRoot: tmp, tool: "codex", origin: "https://other.example", edgeMode: "cloudflare" }),
      false,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("fetchDiscovery verifies protocol, origin, and required local-worker endpoints", async () => {
  const seenHeaders = [];
  const data = await fetchDiscovery("https://app.deskfleet.dev", async (url, init) => {
    seenHeaders.push(init.headers);
    assert.equal(url, "https://app.deskfleet.dev/.well-known/deskbot-connector.json");
    return new Response(
      JSON.stringify({
        protocol: "deskbot.connector.v0.2",
        deployment: { origin: "https://app.deskfleet.dev", edgeMode: "cloudflare" },
        endpoints: {
          deviceStart: "/api/runtime/connect/start",
          deviceStatus: "/api/runtime/connect/status",
          deviceCodes: "/api/runtime/connect/codes",
          pair: "/api/runtime/pair",
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  assert.equal(data.endpoints.deviceCodes, "/api/runtime/connect/codes");
  assert.equal(seenHeaders[0]["User-Agent"], `deskfleet-cli/${VERSION}`);
});

test("runDeviceConnect polls until approved, claims codes once, and never logs secrets", async () => {
  const secretDeviceCode = "pair_superSecretDeviceCode1234567890";
  const secretPairA = "pair_secretPairingCodeClaude1234567890";
  const secretPairB = "pair_secretPairingCodeCodex1234567890";
  const logs = [];
  let statusCalls = 0;
  let browserOpened = false;

  const fetchMock = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("/api/runtime/connect/start")) {
      assert.deepEqual(body, { kind: "local-worker", alias: "Studio Mac", tools: ["claude", "codex"] });
      return new Response(
        JSON.stringify({
          deviceCode: secretDeviceCode,
          userCode: "ABCD-EFGH",
          verificationUrl: "https://app.deskfleet.dev/?view=connect&code=ABCD-EFGH",
          intervalSeconds: 2,
        }),
        { status: 201 },
      );
    }
    if (url.endsWith("/api/runtime/connect/status")) {
      assert.equal(body.deviceCode, secretDeviceCode);
      statusCalls += 1;
      return new Response(JSON.stringify({ status: statusCalls >= 2 ? "approved" : "pending" }), { status: 200 });
    }
    if (url.endsWith("/api/runtime/connect/codes")) {
      assert.equal(body.deviceCode, secretDeviceCode);
      return new Response(
        JSON.stringify({
          alias: "Studio Mac",
          pairings: [
            { tool: "claude", code: secretPairA },
            { tool: "codex", code: secretPairB },
          ],
        }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await runDeviceConnect({
    origin: "https://app.deskfleet.dev",
    endpoints: {
      deviceStart: "/api/runtime/connect/start",
      deviceStatus: "/api/runtime/connect/status",
      deviceCodes: "/api/runtime/connect/codes",
    },
    alias: "Studio Mac",
    tools: ["claude", "codex"],
    printUrl: true,
    fetchImpl: fetchMock,
    openBrowserImpl: () => {
      browserOpened = true;
      return true;
    },
    sleepImpl: async () => {},
    log: (line) => logs.push(String(line)),
  });

  assert.equal(browserOpened, false);
  assert.equal(statusCalls, 2);
  assert.equal(result.userCode, "ABCD-EFGH");
  assert.deepEqual(result.pairings, [
    { tool: "claude", code: secretPairA },
    { tool: "codex", code: secretPairB },
  ]);
  const allOutput = logs.join("\n");
  assert.match(allOutput, /ABCD-EFGH/);
  assert.ok(!allOutput.includes(secretDeviceCode), "deviceCode must never appear in stdout");
  assert.ok(!allOutput.includes(secretPairA), "pairing code must never appear in stdout");
  assert.ok(!allOutput.includes(secretPairB), "pairing code must never appear in stdout");
});

test("buildPowerShellCommand safely single-quotes literals and array parameters", () => {
  const argv = buildPowerShellCommand("C:\\Users\\O'Brien\\install-deskbot-fleet.ps1", [
    ["Workspace", "C:\\dev\\my $repo"],
    ["Alias", "Bob's PC"],
    ["Driver", ["claude", "codex"]],
    ["ApproveAdapters", true],
    ["NoStartup", true],
  ]);
  assert.equal(argv[0], "powershell.exe");
  const cmd = argv.at(-1);
  assert.match(cmd, /& 'C:\\Users\\O''Brien\\install-deskbot-fleet\.ps1'/);
  assert.match(cmd, /-Workspace 'C:\\dev\\my \$repo'/);
  assert.match(cmd, /-Alias 'Bob''s PC'/);
  assert.match(cmd, /-Driver @\('claude','codex'\)/);
  assert.match(cmd, /-ApproveAdapters -NoStartup; if \(-not \$\?\) \{ exit 1 \}$/);
});

test("expandHome and ensureLocalGitWorkspace initialize a clean local workspace without GitHub", () => {
  assert.equal(expandHome("~", "/Users/alice"), "/Users/alice");
  assert.equal(expandHome("~/proj", "/Users/alice"), path.join("/Users/alice", "proj"));
  assert.equal(defaultWorkspaceDir("/Users/alice"), path.join("/Users/alice", "deskfleet-workspace"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deskfleet-ws-test-"));
  const wsDir = path.join(tmp, "fresh-workspace");
  try {
    const refused = ensureLocalGitWorkspace(wsDir, { allowInit: false });
    assert.equal(refused.ok, false);
    const created = ensureLocalGitWorkspace(wsDir, { allowInit: true });
    assert.equal(created.ok, true);
    assert.equal(created.initialized, true);
    assert.equal(fs.existsSync(path.join(created.root, ".git")), true);
    const reused = ensureLocalGitWorkspace(wsDir, { allowInit: false });
    assert.equal(reused.ok, true);
    assert.equal(reused.initialized, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseModelSpec parses single and multi-tool --model overrides and rejects unknown tools", () => {
  assert.deepEqual(parseModelSpec(["opencode/glm-5.3-flash-free"], ["opencode"]), {
    opencode: "opencode/glm-5.3-flash-free",
  });
  assert.deepEqual(
    parseModelSpec(["opencode=opencode/glm-5.3-flash-free,codex=openai/gpt-5.4"], ["opencode", "codex"]),
    { opencode: "opencode/glm-5.3-flash-free", codex: "openai/gpt-5.4" },
  );
  assert.throws(
    () => parseModelSpec(["openai/gpt-5.4"], ["opencode", "codex"]),
    /qualify each model as tool=provider\/model/,
  );
  assert.throws(
    () => parseModelSpec(["claude=anthropic/sonnet"], ["codex"]),
    /not in --tools/,
  );
});

test("parseModelLines strips ANSI/headers and deduplicates models", () => {
  const raw = "\x1b[32mopencode/beam-free\x1b[0m\nModels\nopencode/glm-5.3-flash-free  free\nopencode/beam-free\n";
  const parsed = parseModelLines(raw, 10);
  assert.deepEqual(parsed.availableModels, ["opencode/beam-free", "opencode/glm-5.3-flash-free"]);
  assert.equal(parsed.totalModels, 2);
});

test("applyPinnedWorkerModels writes driver.model cleanly into worker.json", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deskfleet-model-test-"));
  try {
    const workerDir = path.join(tmp, "workers", "opencode");
    fs.mkdirSync(workerDir, { recursive: true });
    const cfgPath = path.join(workerDir, "worker.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ driver: { type: "opencode", executable: "/usr/bin/opencode" } }));
    const updated = applyPinnedWorkerModels(tmp, { opencode: "opencode/glm-5.3-flash-free" });
    assert.deepEqual(updated, ["opencode"]);
    const saved = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(saved.driver.model, "opencode/glm-5.3-flash-free");
    // Second call is idempotent
    assert.deepEqual(applyPinnedWorkerModels(tmp, { opencode: "opencode/glm-5.3-flash-free" }), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runDeviceConnect fails cleanly when approval expires", async () => {
  const fetchMock = async (url) => {
    if (url.endsWith("/start")) {
      return new Response(
        JSON.stringify({
          deviceCode: "pair_expiringDeviceCode1234567890123",
          userCode: "WXYZ-1234",
          verificationUrl: "https://app.deskfleet.dev/?view=connect&code=WXYZ-1234",
          intervalSeconds: 2,
        }),
        { status: 201 },
      );
    }
    if (url.endsWith("/status")) {
      return new Response(JSON.stringify({ status: "expired" }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  await assert.rejects(
    () =>
      runDeviceConnect({
        origin: "https://app.deskfleet.dev",
        endpoints: { deviceStart: "/start", deviceStatus: "/status", deviceCodes: "/codes" },
        alias: "Studio Mac",
        tools: ["codex"],
        printUrl: true,
        fetchImpl: fetchMock,
        sleepImpl: async () => {},
        log: () => {},
      }),
    /expired/i,
  );
});

test("parseArgs parses mcp command and --unbound / --no-unbound / --skip-mcp flags", () => {
  const mcpUnbound = parseArgs(["mcp", "--unbound", "--json"]);
  assert.equal(mcpUnbound.command, "mcp");
  assert.equal(mcpUnbound.flags.unbound, true);
  assert.equal(mcpUnbound.flags.json, true);

  const mcpStrict = parseArgs(["mcp", "--no-unbound"]);
  assert.equal(mcpStrict.flags.unbound, false);

  const initSkip = parseArgs(["init", "--skip-mcp", "--unbound"]);
  assert.equal(initSkip.flags.skipMcp, true);
  assert.equal(initSkip.flags.unbound, true);

  assert.throws(() => parseArgs(["mcp", "--unbound", "--no-unbound"]), /Cannot pass both --unbound and --no-unbound/);
});

test("formatMcpSetupGuide tailors Allow unbound Calls guidance, WorkBuddy/CodeBuddy setup, and 10-minute code recovery", () => {
  const withUnbound = formatMcpSetupGuide({ allowUnboundCalls: true });
  assert.match(withUnbound, /https:\/\/mcp\.deskfleet\.dev\/mcp/);
  assert.match(withUnbound, /Check "Allow unbound Calls"/);
  assert.match(withUnbound, /Verify with email code/);
  assert.match(withUnbound, /10 minutes/);
  assert.match(withUnbound, /WorkBuddy AI Desktop/);
  assert.match(withUnbound, /codebuddy mcp add -s user --transport http deskfleet/);
  assert.match(withUnbound, /\$\{DESKFLEET_TOKEN\}/);
  assert.match(withUnbound, /DeferExecuteTool/);

  const prOnly = formatMcpSetupGuide({ allowUnboundCalls: false });
  assert.match(prOnly, /Leave "Allow unbound Calls" unchecked/);
  assert.match(prOnly, /Verify with email code/);
});

test("runMcpSetup outputs JSON and non-interactive guide cleanly", async () => {
  const jsonLines = [];
  const rcJson = await runMcpSetup(
    { unbound: true, json: true },
    { interactive: false, claudeExecutable: null, codebuddyExecutable: "/usr/local/bin/codebuddy", log: (msg) => jsonLines.push(msg) },
  );
  assert.equal(rcJson, 0);
  const payload = JSON.parse(jsonLines.join("\n"));
  assert.equal(payload.cliVersion, VERSION);
  assert.equal(payload.mcpUrl, DEFAULT_MCP_URL);
  assert.equal(payload.allowUnboundCalls, true);
  assert.equal(payload.codebuddyDetected, true);
  assert.match(payload.codebuddyAddCommand, /\$\{DESKFLEET_TOKEN\}/);
  assert.match(payload.codebuddyHeadlessHint, /DeferExecuteTool/);
  assert.match(payload.workbuddyDesktopNote, /WorkBuddy AI Desktop/);
  assert.equal(payload.approvalNotes.freshIdentityWindowMinutes, 10);

  const textLines = [];
  const rcText = await runMcpSetup(
    { unbound: false, json: false },
    { interactive: false, claudeExecutable: null, codebuddyExecutable: null, log: (msg) => textLines.push(msg) },
  );
  assert.equal(rcText, 0);
  assert.match(textLines.join("\n"), /Leave "Allow unbound Calls" unchecked/);
});
