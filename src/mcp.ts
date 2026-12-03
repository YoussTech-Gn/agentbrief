import readline from "node:readline";
import { checkBrief } from "./check.js";
import { planCompilation } from "./compile.js";
import { loadLayers } from "./layers.js";
import { listPending, proposeChange } from "./proposals.js";
import { applyVariant } from "./render.js";
import { markStepDone, renderHandoff, writeHandoff, type HandoffSections } from "./handoff.js";
import { rulesForPath, scopedGlobs } from "./scoped.js";
import type { CompileOptions, LayerName, Scope, Variant } from "./types.js";

export interface McpContext extends CompileOptions {
  version: string;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

/** Newest first. The server answers with the client's version when it knows it. */
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const RESOURCES = [
  {
    uri: "brief://project",
    name: "Project brief",
    description: "The compiled project brief.",
    mimeType: "text/markdown",
  },
  {
    uri: "brief://handoff",
    name: "Handoff",
    description: "The current work handoff, with facts computed from git.",
    mimeType: "text/markdown",
  },
];

const TOOLS = [
  {
    name: "get_brief",
    description:
      "Return the compiled builder brief (personal methodology, stacks, and project instructions).",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["project", "global"], default: "project" },
        variant: { type: "string", enum: ["full", "short"], default: "full" },
      },
    },
  },
  {
    name: "get_rules_for_path",
    description:
      "Return path-scoped rules (declared with applies_to/globs in .brief/*.md) that match a specific repository file path.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Repository-relative file path, e.g. src/api/users.ts" },
        variant: { type: "string", enum: ["full", "short"], default: "full" },
      },
    },
  },
  {
    name: "propose_rule",
    description:
      "Submit a suggested rule or preference into the agentbrief inbox without directly editing source files.",
    inputSchema: {
      type: "object",
      required: ["title", "body"],
      properties: {
        title: { type: "string" },
        body: { type: "string" },
        layer: { type: "string", enum: ["personal", "stack", "project"], default: "project" },
        file: { type: "string", description: "Target markdown file inside the layer (e.g. preferences.md or project.md)." },
        action: { type: "string", enum: ["append", "prepend"], default: "append" },
      },
    },
  },
  {
    name: "list_proposals",
    description: "List pending proposals waiting for human review in the agentbrief inbox.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "check_brief",
    description:
      "Run agentbrief drift, budget, and project fact checks and return structured findings.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["project", "global"] },
        strict: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "get_handoff",
    description:
      "Return the current work handoff (goal, plan, decisions, what failed, next step) plus facts computed from git. Read it first when resuming work.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "write_handoff",
    description:
      "Update the handoff. Only the sections you pass change. Write what only you know: decisions and why, what you tried and failed, the exact next step. Git facts are computed for you.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string" },
        plan: { type: "array", items: { type: "string" }, description: "Steps, in order. Replaces the plan." },
        decisions: { type: "string" },
        tried_failed: { type: "string" },
        next_step: { type: "string", description: "The exact next action, with a file path or command." },
        open_questions: { type: "string" },
        status: { type: "string", enum: ["in_progress", "ready_for_handoff", "done", "blocked"] },
        tool: { type: "string", description: "Which agent is writing, for example claude or codex." },
        expected_revision: { type: "number", description: "Reject the write if the handoff changed since you read it." },
      },
    },
  },
  {
    name: "mark_step_done",
    description: "Tick one plan step as done, by its 1-based number.",
    inputSchema: {
      type: "object",
      required: ["step"],
      properties: { step: { type: "number" } },
    },
  },
];

/** Handle a single JSON-RPC 2.0 MCP request. Returns null for notifications. */
export async function handleMcpRequest(
  req: JsonRpcRequest,
  ctx: McpContext,
): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;
  const isNotification = req.id === undefined;

  if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
    return null;
  }

  try {
    if (req.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiateProtocol(req.params?.["protocolVersion"]),
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "agentbrief", version: ctx.version },
        },
      };
    }

    if (req.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (req.method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    }

    if (req.method === "resources/list") {
      return { jsonrpc: "2.0", id, result: { resources: RESOURCES } };
    }

    if (req.method === "resources/read") {
      const uri = typeof req.params?.["uri"] === "string" ? req.params["uri"] : "";
      const text = await readResource(uri, ctx);
      return {
        jsonrpc: "2.0",
        id,
        result: { contents: [{ uri, mimeType: "text/markdown", text }] },
      };
    }

    if (req.method === "tools/call") {
      const name = typeof req.params?.["name"] === "string" ? req.params["name"] : "";
      const args = isRecord(req.params?.["arguments"]) ? req.params["arguments"] : {};
      const output = await callTool(name, args, ctx);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: output }],
        },
      };
    }

    if (isNotification) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  } catch (error) {
    if (isNotification) return null;
    const message = error instanceof Error ? error.message : String(error);
    if (req.method === "tools/call") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Error: ${message}` }],
          isError: true,
        },
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message },
    };
  }
}

/** Start the MCP server on stdin/stdout using newline-delimited JSON-RPC 2.0. */
export async function serveMcp(ctx: McpContext): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      const err: JsonRpcResponse = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      };
      process.stdout.write(`${JSON.stringify(err)}\n`);
      continue;
    }
    const res = await handleMcpRequest(req, ctx);
    if (res) {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    }
  }
}

function negotiateProtocol(requested: unknown): string {
  return typeof requested === "string" && SUPPORTED_PROTOCOLS.includes(requested)
    ? requested
    : (SUPPORTED_PROTOCOLS[0] as string);
}

async function readResource(uri: string, ctx: McpContext): Promise<string> {
  if (uri === "brief://project") return callTool("get_brief", {}, ctx);
  if (uri === "brief://handoff") return callTool("get_handoff", {}, ctx);
  throw new Error(`Unknown resource: ${uri}`);
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  ctx: McpContext,
): Promise<string> {
  switch (name) {
    case "get_brief": {
      const scope: Scope = args["scope"] === "global" ? "global" : "project";
      const variant: Variant | undefined =
        args["variant"] === "short" ? "short" : args["variant"] === "full" ? "full" : undefined;
      const planned = await planCompilation({ ...ctx, scopes: [scope], variant });
      const chosen =
        planned.plans.find((p) => p.scope === scope && p.target === "agents") ??
        planned.plans.find((p) => p.scope === scope);
      if (!chosen) return "No brief found for the requested scope.";
      return chosen.inner;
    }
    case "get_rules_for_path": {
      const filePath = typeof args["path"] === "string" ? args["path"].trim() : "";
      if (!filePath) throw new Error("`path` is required.");
      const variant: Variant = args["variant"] === "short" ? "short" : "full";
      const layers = await loadLayers(ctx.cwd, ctx.briefHome);
      const matched = rulesForPath(layers.project, filePath);
      if (matched.length === 0) {
        return `No path-scoped rules matched "${filePath}".`;
      }
      return matched
        .map((doc) => {
          const globs = scopedGlobs(doc).join(", ");
          const body = applyVariant(doc.body, variant);
          return `## ${doc.title} (${globs})\n\n${body}`;
        })
        .join("\n\n---\n\n");
    }
    case "propose_rule": {
      const title = typeof args["title"] === "string" ? args["title"] : "";
      const body = typeof args["body"] === "string" ? args["body"] : "";
      const layer: LayerName =
        args["layer"] === "personal" || args["layer"] === "stack" || args["layer"] === "project"
          ? args["layer"]
          : "project";
      const given = typeof args["file"] === "string" ? args["file"].trim() : "";
      if (!given && layer === "stack") {
        throw new Error("A stack proposal needs `file`, the stack id (for example typescript).");
      }
      const file = given || (layer === "project" ? "project.md" : "preferences.md");
      const action = args["action"] === "prepend" ? "prepend" : "append";
      const proposal = await proposeChange({
        cwd: ctx.cwd,
        briefHome: ctx.briefHome,
        title,
        body,
        layer,
        file,
        action,
        source: "mcp",
      });
      return JSON.stringify(
        {
          status: "pending",
          id: proposal.id,
          layer: proposal.layer,
          file: proposal.file,
          message: "Recorded in inbox. A human must accept it with `agentbrief review`.",
        },
        null,
        2,
      );
    }
    case "list_proposals": {
      const pending = await listPending(ctx.cwd, ctx.briefHome);
      return JSON.stringify(
        pending.map((p) => ({
          id: p.id,
          title: p.title,
          layer: p.layer,
          file: p.file,
          source: p.source,
          created: p.created,
        })),
        null,
        2,
      );
    }
    case "check_brief": {
      const scopes: Scope[] | undefined =
        args["scope"] === "global" ? ["global"] : args["scope"] === "project" ? ["project"] : undefined;
      const strict = Boolean(args["strict"]);
      const report = await checkBrief({ ...ctx, scopes, strict });
      return JSON.stringify(report, null, 2);
    }
    case "get_handoff":
      return renderHandoff(ctx.cwd);
    case "write_handoff": {
      const sections: HandoffSections = {};
      for (const key of ["goal", "decisions", "tried_failed", "next_step", "open_questions"] as const) {
        if (typeof args[key] === "string") sections[key] = args[key];
      }
      const plan = args["plan"];
      if (Array.isArray(plan)) sections.plan = plan.filter((item): item is string => typeof item === "string");
      const result = await writeHandoff(ctx.cwd, {
        sections,
        status: typeof args["status"] === "string" ? args["status"] : undefined,
        tool: typeof args["tool"] === "string" ? args["tool"] : undefined,
        expectedRevision: typeof args["expected_revision"] === "number" ? args["expected_revision"] : undefined,
      });
      return JSON.stringify(result, null, 2);
    }
    case "mark_step_done": {
      const step = typeof args["step"] === "number" ? args["step"] : Number.NaN;
      return JSON.stringify(await markStepDone(ctx.cwd, step), null, 2);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
