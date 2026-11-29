import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { evalBrief } from "../dist/eval.js";
import { handleMcpRequest, SUPPORTED_PROTOCOL_VERSIONS } from "../dist/mcp.js";
import { compileOptions, makeWorkspace, PROJECT, write } from "./helpers.mjs";

const TASK = "# Task\n\nAdd a health() function.\n"; // trimmed: 32 characters

test("eval measures both arms with chars_per_token from brief.toml", async () => {
  const workspace = await makeWorkspace();
  try {
    await write(path.join(workspace.cwd, ".brief", "brief.toml"), "[budget]\nchars_per_token = 3\n");
    await write(path.join(workspace.cwd, ".brief", "project.md"), PROJECT);
    await write(path.join(workspace.root, "task.md"), TASK);
    const result = await evalBrief({ ...compileOptions(workspace), task: path.join(workspace.root, "task.md"), outDir: path.join(workspace.root, "out") });
    const saved = JSON.parse(await readFile(result.outFile, "utf8"));

    assert.equal(result.withoutBriefTokens, Math.ceil(saved.without_brief.prompt.length / 3));
    assert.equal(result.withBriefTokens, Math.ceil(saved.with_brief.prompt.length / 3));
    assert.equal(result.withoutBriefTokens, 11); // ceil(32 / 3); the old hardcoded / 4 gave 8
    assert.ok(saved.with_brief.prompt.length > saved.without_brief.prompt.length, "brief was added");
    assert.equal(saved.with_brief.tokens_estimate, result.withBriefTokens);
    assert.equal(saved.without_brief.tokens_estimate, result.withoutBriefTokens);
  } finally {
    await workspace.cleanup();
  }
});

test("eval on a project with no brief measures both arms at the default chars_per_token", async () => {
  const workspace = await makeWorkspace();
  try {
    await rm(workspace.briefHome, { recursive: true, force: true }); // no ~/.brief and no .brief
    await write(path.join(workspace.root, "task.md"), TASK);
    const result = await evalBrief({ ...compileOptions(workspace), task: path.join(workspace.root, "task.md"), outDir: path.join(workspace.root, "out") });
    const saved = JSON.parse(await readFile(result.outFile, "utf8"));

    assert.equal(result.withoutBriefTokens, 8); // 32 / 4
    assert.equal(result.withBriefTokens, Math.ceil(saved.with_brief.prompt.length / 4));
  } finally {
    await workspace.cleanup();
  }
});

test("eval with no project brief still honours a global chars_per_token", async () => {
  const workspace = await makeWorkspace();
  try {
    await write(path.join(workspace.briefHome, "brief.toml"), "[budget]\nchars_per_token = 3\n");
    await write(path.join(workspace.root, "task.md"), TASK);
    const result = await evalBrief({ ...compileOptions(workspace), task: path.join(workspace.root, "task.md"), outDir: path.join(workspace.root, "out") });
    const saved = JSON.parse(await readFile(result.outFile, "utf8"));
    assert.equal(result.withoutBriefTokens, 11);
    assert.equal(result.withBriefTokens, Math.ceil(saved.with_brief.prompt.length / 3));
  } finally {
    await workspace.cleanup();
  }
});

async function initialize(params) {
  const workspace = await makeWorkspace();
  try {
    const res = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize", params }, { ...compileOptions(workspace), version: "0.4.1" });
    return res?.result?.protocolVersion;
  } finally {
    await workspace.cleanup();
  }
}

test("MCP initialize echoes every supported protocol version the client asks for", async () => {
  assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes("2024-11-05"), "2024-11-05 stays supported");
  for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
    assert.equal(await initialize({ protocolVersion: version, capabilities: {}, clientInfo: { name: "t", version: "1" } }), version);
  }
});

test("MCP initialize answers an unsupported or missing version with the latest supported", async () => {
  const latest = SUPPORTED_PROTOCOL_VERSIONS[0];
  assert.equal(await initialize({ protocolVersion: "2099-01-01" }), latest);
  assert.equal(await initialize({ protocolVersion: "2025-03-26" }), latest);
  assert.equal(await initialize({ protocolVersion: 20241105 }), latest);
  assert.equal(await initialize(undefined), latest);
});
