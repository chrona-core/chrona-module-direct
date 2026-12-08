import { createHash, randomUUID } from "node:crypto";
import { link, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applicationCall, chrona, on } from "chrona";
import { defaultBaseUrl, modelSettings, ModelRequestError, reply, type Message, type ModelSettings } from "./model";

const name = "Direct model API";
const secretName = "direct_model_api";
const operations = new Map<string, AbortController>();
const settingsPath = join(chrona.paths.data, "model.json");
type Start = { operationId: string; sessionDir: string; prompt: string; systemPrompt: string; model?: string; callbacks: string; deadline: string | null; configurationRevision?: string };
type Outcome = { outcome: "finished" | "failed" | "timed_out"; sessionId: string | null; error: string | null; stopEvidence?: "provider_idle" };
type Turn = { id: string; at: string; prompt: string; text: string };
type Receipt = { digest: string; outcome: Outcome | null };

async function read<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
async function save(path: string, data: unknown, create = false) {
  const staging = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    if (create) await link(staging, path);
    else await rename(staging, path);
  } finally { await rm(staging, { force: true }); }
}
function digest(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function receiptPath(id: string) { return join(chrona.paths.data, `run-${digest(id)}.json`); }
function historyPath(sessionDir: string) { return join(sessionDir, "direct.json"); }
async function key() {
  try { return (await chrona.secret({ name: secretName })).value.apiKey ?? ""; }
  catch (error) {
    if ((error as { code?: string }).code !== "unavailable") throw error;
    return "";
  }
}
async function register(settings?: ModelSettings) {
  await applicationCall("agent.register", {
    id: "direct", name, protocolVersion: 1,
    capabilities: { conversation: true, completion: false, native: false, images: false, interactions: false, resume: true, liveTranscript: true },
    endpoints: { health: "health", start: "start", status: "status", inject: "inject", abort: "abort", release: "release", transcript: "transcript", inspect: "inspect" },
    inspections: [{ query: "models", scope: "provider", version: 1 }],
    configuration: { tool: "settings", revision: digest(settings ?? null) },
  });
}

async function settings(args: Record<string, unknown>) {
  let current = await read<ModelSettings>(settingsPath);
  if (args.action === "test-connection") {
    if (!current) return { ok: false, message: "请先填写模型 ID。" };
    try {
      await reply(current, await key(), [{ role: "user", content: "Reply with OK." }], AbortSignal.timeout(12_000));
      return { ok: true, message: "模型连接测试通过" };
    } catch (error) { return { ok: false, message: replyError(error) }; }
  }
  if (args.action === "validate" || args.action === "write") {
    const input = args.action === "validate" ? args.input as typeof args : args;
    const next = modelSettings(input.values as typeof args);
    if (current && current.baseUrl !== next.baseUrl) {
      const message = "为避免把 API Key 发给其他服务，已保存的 Base URL 不可更改。";
      if (args.action === "validate") return { ok: false, message };
      throw new Error(message);
    }
    if (args.action === "validate") return { ok: true, message: "模型设置有效。" };
    await save(settingsPath, next);
    await register(next);
    current = next;
  }
  return { version: 1, values: current ?? { baseUrl: "", model: "" }, managedCredentials: [secretName], sections: [{
    id: "model", title: "Model connection", validate: true, fields: [
      { key: "apiKey", kind: "secret", label: "API Key", secretName, secretField: "apiKey", configured: !!await key(), required: true },
      { key: "model", kind: "string", label: "Model ID", required: true },
      { key: "baseUrl", kind: "string", label: "Base URL", placeholder: defaultBaseUrl, immutableOnEdit: !!current },
    ],
  }] };
}

function replyError(error: unknown) {
  return error instanceof ModelRequestError ? error.message
    : error instanceof Error && error.name === "TimeoutError" ? "模型请求超时。" : "无法读取模型回复。";
}

async function run(input: Start, config: ModelSettings, apiKey: string, controller: AbortController, receipt: Receipt) {
  const { operationId, sessionDir, callbacks } = input;
  const emit = (event: Record<string, unknown>) => applicationCall("runtime-callback.event", { callbackId: callbacks, event });
  const timer = input.deadline ? setTimeout(() => controller.abort(new DOMException("Deadline reached", "TimeoutError")), Math.max(0, Date.parse(input.deadline) - Date.now())) : undefined;
  try {
    const history = await read<Turn[]>(historyPath(sessionDir)) ?? [];
    const messages: Message[] = input.systemPrompt ? [{ role: "system", content: input.systemPrompt }] : [];
    for (const turn of history) messages.push({ role: "user", content: turn.prompt }, { role: "assistant", content: turn.text });
    messages.push({ role: "user", content: input.prompt });
    const { text, usage } = await reply({ ...config, model: input.model || config.model }, apiKey, messages, controller.signal);
    controller.signal.throwIfAborted();
    const inputTokens = usage?.prompt_tokens, outputTokens = usage?.completion_tokens;
    if (Number.isSafeInteger(inputTokens) && inputTokens! >= 0 && Number.isSafeInteger(outputTokens) && outputTokens! >= 0 && Number.isSafeInteger(inputTokens! + outputTokens!)) {
      await emit({ kind: "usage", value: { scope: "run", input: inputTokens, output: outputTokens, cacheRead: 0, cacheWrite: 0,
        total: inputTokens! + outputTokens!, cost: 0, contextTokens: null, contextWindow: null } });
    }
    controller.signal.throwIfAborted();
    await save(historyPath(sessionDir), [...history, { id: operationId, at: new Date().toISOString(), prompt: input.prompt, text }]);
    receipt.outcome = { outcome: "finished", sessionId: operationId, error: null };
  } catch (error) {
    const message = controller.signal.aborted ? "模型请求已停止。" : replyError(error);
    // This provider has no child process or pending tool work once its request has settled.
    receipt.outcome = { outcome: controller.signal.reason?.name === "TimeoutError" ? "timed_out" : "failed", sessionId: null, error: message };
  } finally { clearTimeout(timer); }
  try { await save(receiptPath(operationId), receipt); }
  finally { operations.delete(operationId); }
  await emit({ kind: "settled", operationId, outcome: receipt.outcome });
}

on("activated", async () => { await register(await read<ModelSettings>(settingsPath)); return {}; });
on("tool", async ({ id, args }) => {
  const handle = async () => {
    if (id === "settings") return settings(args);
    if (id === "health" || id === "inspect" || id === "start") {
      const config = await read<ModelSettings>(settingsPath);
      if (id === "inspect") return { query: "models", version: 1, data: { defaultModel: config?.model ?? null, nextCursor: null,
        models: config ? [{ id: config.model, label: config.model, effort: null }] : [] } };
      const apiKey = await key();
      const error = !apiKey ? "请先填写 API Key。" : !config ? "请先填写模型 ID。" : null;
      if (id === "health") return { name, available: !error, supportsRunModel: true, complete: false, sandboxed: false, error };
      const input = args as unknown as Start;
      const { operationId } = input;
      const hash = digest(input);
      const path = receiptPath(operationId);
      const unavailable = error ?? (config && input.configurationRevision === digest(config) ? null : "模型设置已变化，请重新发起对话。");
      const receipt: Receipt = { digest: hash, outcome: unavailable ? { outcome: "failed", sessionId: null, error: unavailable } : null };
      try { await save(path, receipt, true); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if ((await read<Receipt>(path))?.digest !== hash) throw new Error("模型请求与已有回执不一致。");
        return { operationId };
      }
      if (receipt.outcome || !config) return { operationId };
      const controller = new AbortController();
      operations.set(operationId, controller);
      void run(input, config, apiKey, controller, receipt).catch(error => console.error(JSON.stringify({ component: "direct", event: "run_settlement_failed", operationId, error: (error as { code?: string }).code ?? "failed" })));
      return { operationId };
    }
    if (id === "transcript") return (await read<Turn[]>(historyPath(String(args.sessionDir))) ?? []).slice(-Number(args.limit)).map(({ id, at, text }) => ({ kind: "text", id, at, text }));
    const operationId = String(args.operationId);
    if (id === "status") {
      const receipt = await read<Receipt>(receiptPath(operationId));
      return { operationId, outcome: receipt?.outcome ?? null, failure: !receipt?.outcome && !operations.has(operationId) };
    }
    if (id === "abort") { operations.get(operationId)?.abort(); return { requested: true }; }
    if (id === "release" && !operations.has(operationId)) return { released: true };
    throw new Error(id === "inject" ? "直连模型正在生成回复，请在此轮结束后发送下一条消息。" : "模型操作仍在运行。");
  };
  return { result: await handle() };
});
