import path from "node:path";
import { planCompilation } from "./compile.js";
import { baseConfig } from "./config.js";
import { loadLayers } from "./layers.js";
import type { CompileOptions } from "./types.js";
import { estimateTokens, readText, stamp, writeText } from "./util.js";

const DEFAULT_TASK = `# Task

Add a \`health()\` function that returns \`{ ok: true }\` and a test that calls it.

Keep the change inside the existing module style. Do not add a dependency.
`;

export interface EvalResult {
  outFile: string;
  stub: true;
  withBriefTokens: number;
  withoutBriefTokens: number;
}

/**
 * Record the same task with and without the compiled brief.
 * This does not call a model. See evals/README.md.
 */
export async function evalBrief(options: CompileOptions & { task?: string; outDir?: string }): Promise<EvalResult> {
  const taskPath = options.task;
  const task = taskPath ? ((await readText(taskPath)) ?? DEFAULT_TASK) : DEFAULT_TASK;
  const charsPerToken = await loadCharsPerToken(options);
  let withBrief = task.trim();
  try {
    const planned = await planCompilation({ ...options, scopes: options.scopes ?? ["project"] });
    const project = planned.plans.find((plan) => plan.scope === "project" && plan.target === "agents") ?? planned.plans[0];
    if (project) {
      withBrief = `${task.trim()}\n\n---\n\n${project.inner}`;
    }
  } catch {
    /* A repo with no brief still produces a comparable pair. */
  }
  // Both arms are measured the same way: the exact prompt that is recorded,
  // divided by the configured chars_per_token, as `agentbrief check` does.
  const withTokens = estimateTokens(withBrief, charsPerToken);
  const withoutTokens = estimateTokens(task.trim(), charsPerToken);
  const result = {
    stub: true as const,
    note: "This harness does not call a model. model_output is null on both arms. Wire a runner yourself if you want scores; brief only records the prompts and token estimates.",
    recordedAt: new Date().toISOString(),
    task: task.trim(),
    without_brief: {
      prompt: task.trim(),
      tokens_estimate: withoutTokens,
      model_output: null,
    },
    with_brief: {
      prompt: withBrief,
      tokens_estimate: withTokens,
      model_output: null,
    },
  };
  const dir = options.outDir ?? path.join(options.cwd, "evals", "results");
  const outFile = path.join(dir, `${stamp()}.json`);
  await writeText(outFile, `${JSON.stringify(result, null, 2)}\n`);
  return { outFile, stub: true, withBriefTokens: withTokens, withoutBriefTokens: withoutTokens };
}

/**
 * `chars_per_token` from brief.toml (project over global), or the default when
 * there is no config or it cannot be read. A repo with no brief still gets a
 * comparable pair, measured with the default.
 */
async function loadCharsPerToken(options: CompileOptions): Promise<number> {
  try {
    const layers = await loadLayers(options.cwd, options.briefHome);
    return layers.config.charsPerToken;
  } catch {
    return baseConfig().charsPerToken;
  }
}
