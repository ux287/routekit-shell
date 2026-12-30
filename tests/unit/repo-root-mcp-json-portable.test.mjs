import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// backlog.fix.mcp-json-portable-across-machines — guard the repo-root .mcp.json
// against host-specific absolute home paths returning to any server env value.
const ROOT = path.join(fileURLToPath(import.meta.url), "../../..");
const REPO_MCP_JSON = path.join(ROOT, ".mcp.json");

// Host-specific home forms, anchored to the START of the value so a URL with a /home/ segment
// (https://host/home/x) is not flagged: /Users/<x>, /home/<x>, /root or /root/..., ~ or ~/...,
// and the Windows X:\Users\ / X:/Users/ form.
const HOME_PATH_RE = /^(?:\/Users\/|\/home\/|\/root(?:\/|$)|~(?:\/|$)|[A-Za-z]:[\\/]Users[\\/])/;

function findHomePathEnvValues(config) {
  const findings = [];
  const servers = config?.mcpServers ?? {};
  for (const [server, def] of Object.entries(servers)) {
    const env = def?.env ?? {};
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === "string" && HOME_PATH_RE.test(value)) {
        findings.push({ server, key, value });
      }
    }
  }
  return findings;
}

function checkMcpJsonAt(file) {
  if (!fs.existsSync(file)) return { present: false, findings: [] };
  let config;
  try {
    config = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (err) {
    throw new Error(`Malformed JSON in ${file}: ${err.message}`);
  }
  return { present: true, findings: findHomePathEnvValues(config) };
}

describe("repo-root .mcp.json portability guard", () => {
  it("flags a /Users/ absolute path in a server env value", () => {
    const value = "/Users/example-user/Documents/projects/routekit-shell-core";
    const config = {
      mcpServers: {
        "rks-gov": { env: { ROUTEKIT_REPO_ROOT: value, ROUTEKIT_PROJECT_ID: "routekit-shell-core" } },
      },
    };
    expect(findHomePathEnvValues(config)).toEqual([{ server: "rks-gov", key: "ROUTEKIT_REPO_ROOT", value }]);
  });

  it("flags a /home/ absolute path in a server env value", () => {
    const value = "/home/example-user/Work/routekit-shell-core";
    const config = {
      mcpServers: { rks: { env: { ROUTEKIT_PROJECT_ROOT: value, RKS_VIA_DEFAULT: "ide" } } },
    };
    expect(findHomePathEnvValues(config)).toEqual([{ server: "rks", key: "ROUTEKIT_PROJECT_ROOT", value }]);
  });

  it("flags every offending env value across all servers", () => {
    const abs = "/Users/example-user/Documents/projects/routekit-shell-core";
    const config = {
      mcpServers: {
        "rks-gov": { env: { ROUTEKIT_REPO_ROOT: abs, ROUTEKIT_PROJECT_ID: "routekit-shell-core" } },
        rks: { env: { ROUTEKIT_REPO_ROOT: abs, ROUTEKIT_PROJECT_ROOT: abs, RKS_VIA_DEFAULT: "ide" } },
      },
    };
    const findings = findHomePathEnvValues(config);
    expect(findings).toHaveLength(3);
    expect(findings.map((f) => `${f.server}.${f.key}`).sort()).toEqual([
      "rks-gov.ROUTEKIT_REPO_ROOT",
      "rks.ROUTEKIT_PROJECT_ROOT",
      "rks.ROUTEKIT_REPO_ROOT",
    ]);
  });

  it("accepts portable env values and servers without an env block", () => {
    const config = {
      mcpServers: {
        "rks-gov": { env: { ROUTEKIT_PROJECT_ID: "routekit-shell-core" } },
        rks: { env: { ROUTEKIT_PROJECT_ROOT: ".", RKS_VIA_DEFAULT: "ide", OTHER: "${workspaceFolder}" } },
        github: { command: "bash", args: ["-lc", "true"] },
      },
    };
    expect(findHomePathEnvValues(config)).toEqual([]);
  });

  it("treats an absent .mcp.json as passing", () => {
    const missing = path.join(os.tmpdir(), `rks-no-such-dir-${process.pid}-${Date.now()}`, ".mcp.json");
    expect(checkMcpJsonAt(missing)).toEqual({ present: false, findings: [] });
  });

  it("reads an .mcp.json file on disk and reports its home-path env values", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-mcp-json-"));
    try {
      const file = path.join(dir, ".mcp.json");
      const config = { mcpServers: { rks: { env: { ROUTEKIT_REPO_ROOT: "/home/example-user/repo" } } } };
      fs.writeFileSync(file, JSON.stringify(config));
      const result = checkMcpJsonAt(file);
      expect(result.present).toBe(true);
      expect(result.findings).toEqual([{ server: "rks", key: "ROUTEKIT_REPO_ROOT", value: "/home/example-user/repo" }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // backlog.fix.mcp-json-portable-guard-hardening
  const envConfig = (values) => ({
    mcpServers: { rks: { env: Object.fromEntries(values.map((v, i) => [`K${i}`, v])) } },
  });

  it("flags /root and tilde home forms in a server env value", () => {
    const values = ["/root/x", "/root", "~", "~/Work/repo"];
    const findings = findHomePathEnvValues(envConfig(values));
    expect(findings.map((f) => f.value)).toEqual(values);
  });

  it("still flags /Users/, /home/ and Windows Users home paths with neutral placeholders", () => {
    const values = ["/Users/example-user/p", "/home/example-user/p", "C:\\Users\\example-user\\p"];
    const findings = findHomePathEnvValues(envConfig(values));
    expect(findings.map((f) => f.value)).toEqual(values);
  });

  it("does not flag a URL with a /home/ segment, a relative path, or a workspaceFolder placeholder", () => {
    const values = ["https://example.test/home/x", "./packages/x", "${workspaceFolder}"];
    expect(findHomePathEnvValues(envConfig(values))).toEqual([]);
  });

  it("names the file when .mcp.json holds malformed JSON", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-mcp-json-bad-"));
    try {
      const file = path.join(dir, ".mcp.json");
      const bad = "{ not json";
      fs.writeFileSync(file, bad);
      let parseMessage;
      try {
        JSON.parse(bad);
      } catch (e) {
        parseMessage = e.message;
      }
      let thrown;
      try {
        checkMcpJsonAt(file);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown.message).toContain(file);
      expect(thrown.message).toContain(parseMessage);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("test source embeds no real machine usernames", () => {
    const source = fs.readFileSync(fileURLToPath(import.meta.url), "utf-8");
    for (const name of ["ux" + "287", "vinnie" + "fm"]) {
      expect(source.includes(name), `test source must not contain ${name}`).toBe(false);
    }
  });

  it("repo-root .mcp.json, when present, holds no absolute home path in any server env value", () => {
    const { findings } = checkMcpJsonAt(REPO_MCP_JSON);
    expect(findings, "repo-root .mcp.json env values must be portable (no home-directory path)").toEqual([]);
  });
});
