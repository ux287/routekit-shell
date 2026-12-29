/**
 * cursor-mcp.mjs — provision a child project's .cursor/mcp.json so Cursor's Agents Window starts
 * the same rks MCP server, on the same ide lane, that .mcp.json gives Claude Code.
 * Paths are absolute, as in .mcp.json; Cursor variable expansion is not relied on.
 *
 * @see backlog.feat.cursor-mcp-json-provisioning
 */
import fs from "node:fs";
import path from "node:path";
import { backupBeforeWrite } from "./backup-path.mjs";
import { shellMcpBinary, VIA_DEFAULT_KEY, VIA_DEFAULT_VALUE } from "./repin-mcp.mjs";

export const CURSOR_MCP_REL = path.join(".cursor", "mcp.json");

export function buildCursorRksServer({ projectRoot, projectId, shellRoot }) {
  return {
    command: "node",
    args: [shellMcpBinary(shellRoot)],
    env: {
      ROUTEKIT_PROJECT_ID: projectId,
      ROUTEKIT_PROJECT_ROOT: path.resolve(projectRoot),
      [VIA_DEFAULT_KEY]: VIA_DEFAULT_VALUE,
    },
  };
}

function writeJson(filePath, obj, { backup }) {
  if (backup) backupBeforeWrite(filePath);
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + "\n");
}

/**
 * @returns {{ status: "written" | "merged" | "present" | "unparseable", path: string }}
 */
export function ensureCursorMcpJson({ projectRoot, projectId, shellRoot } = {}) {
  if (!projectRoot || !projectId || !shellRoot) {
    throw new Error("ensureCursorMcpJson: projectRoot, projectId and shellRoot are required");
  }
  const filePath = path.join(projectRoot, CURSOR_MCP_REL);
  const rks = buildCursorRksServer({ projectRoot, projectId, shellRoot });

  if (!fs.existsSync(filePath)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeJson(filePath, { mcpServers: { rks } }, { backup: false });
    return { status: "written", path: filePath };
  }

  let config;
  try {
    config = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return { status: "unparseable", path: filePath };
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return { status: "unparseable", path: filePath };
  }
  // backlog.fix.cursor-mcp-json-mcpservers-shape-guard: a present, non-null mcpServers that is not a
  // plain object (string, number, boolean, array) is the user's value; refuse rather than overwrite it.
  if (
    Object.prototype.hasOwnProperty.call(config, "mcpServers") &&
    config.mcpServers !== null &&
    (typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers))
  ) {
    return { status: "unparseable", path: filePath };
  }
  const servers = config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {};
  if (Object.prototype.hasOwnProperty.call(servers, "rks")) return { status: "present", path: filePath };

  config.mcpServers = { ...servers, rks };
  writeJson(filePath, config, { backup: true });
  return { status: "merged", path: filePath };
}
