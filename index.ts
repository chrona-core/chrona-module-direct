import { createHash, randomUUID } from "node:crypto";
import { link, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applicationCall, chrona, on } from "chrona";
import { defaultBaseUrl, efforts, modelSettings, ModelRequestError, reasoningEffort, reply, userContent, type Message, type ModelSettings } from "./model";

const name = "Direct model API";
const secretName = "direct_model_api";
type Images = Parameters<typeof userContent>[1];
type InputMarker = { kind: "user"; id: string; at: string; inputDigest: string };
type Live = { controller: AbortController; sessionDir: string; partial: string; at: string; input?: InputMarker; queue: string[]; remaining: number; accepting: boolean };
const operations = new Map<string, Live>();
const settingsPath = join(chrona.paths.data, "model.json");
type Start = { operationId: string; sessionDir: string; prompt: string; systemPrompt: string; model?: string; callbacks: string; deadline: string | null; configurationRevision?: string; images?: Images; providerOptions?: { model?: string; thinking?: unknown } };
type Outcome = { outcome: "finished" | "failed" | "timed_out"; sessionId: string | null; error: string | null; stopEvidence?: "provider_idle" };
type Turn = { id: string; at: string; prompt: Message["content"]; text: string; followUp?: true };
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
function inputMarker(id: string, at: string, text: string): InputMarker {
  return { kind: 'user', id: `${id}:user`, at, inputDigest: createHash('sha256').update(text).digest('hex') };
}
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
    capabilities: { conversation: true, completion: false, native: false, images: settings?.images === true, interactions: false, resume: true, liveTranscript: true },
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
    if (current && current.baseUrl !== next.baseUrl && (args.action === "validate" || await key())) {
      const message = "请先清除旧 API Key，单独保存新地址后再填写新密钥。";
      if (args.action === "validate") return { ok: false, message };
      throw new Error(message);
    }
    if (args.action === "validate") return { ok: true, message: "模型设置有效。" };
    await save(settingsPath, next);
    await register(next);
    current = next;
  }
  const configured = !!await key();
  return { version: 1, values: current ?? { baseUrl: "", model: "" }, managedCredentials: [secretName], sections: [{
    id: "model", title: "Model connection", validate: true, fields: [
      { key: "apiKey", kind: "secret", label: "API Key", secretName, secretField: "apiKey", configured, allowClear: true, required: !current },
      { key: "model", kind: "string", label: "Model ID", required: true },
      { key: "baseUrl", kind: "string", label: "Base URL", placeholder: defaultBaseUrl, immutableOnEdit: !!current && configured, ...(current && { description: "更换服务时，先清除旧密钥，单独保存新地址后再填写新密钥。" }) },
      { key: "images", kind: "boolean", label: "Image input", description: "Enable for models that accept images." },
      { key: "reasoning", kind: "boolean", label: "Reasoning effort", description: "Enable for models that accept reasoning_effort." },
      { key: "nonStreaming", kind: "boolean", label: "Return replies all at once", description: "Enable for APIs that reject streaming options." },
    ],
  }] };
}

function replyError(error: unknown) {
  return error instanceof ModelRequestError ? error.message
    : error instanceof Error && error.name === "TimeoutError" ? "模型请求超时。" : "无法读取模型回复。";
}

async function run(input: Start, config: ModelSettings, apiKey: string, live: Live, receipt: Receipt) {
  const { controller } = live;
  const { operationId, sessionDir, callbacks } = input;
  const emit = (event: Record<string, unknown>) => applicationCall("runtime-callback.event", { callbackId: callbacks, event });
  const timer = input.deadline ? setTimeout(() => controller.abort(new DOMException("Deadline reached", "TimeoutError")), Math.max(0, Date.parse(input.deadline) - Date.now())) : undefined;
  try {
    const history = await read<Turn[]>(historyPath(sessionDir)) ?? [];
    const messages: Message[] = input.systemPrompt ? [{ role: "system", content: input.systemPrompt }] : [];
    for (const turn of history) messages.push({ role: "user", content: turn.prompt }, { role: "assistant", content: turn.text });
    const model = input.model || input.providerOptions?.model || config.model;
    const effort = reasoningEffort(config, input.providerOptions?.thinking);
    const onText = (partial: string) => {
      const masked = partial.replaceAll(apiKey, "[redacted]");
      let end = masked.length;
      for (let size = Math.min(end, apiKey.length - 1); size > 0; size--) {
        if (masked.endsWith(apiKey.slice(0, size))) { end -= size; break; }
      }
      live.partial = masked.slice(0, Math.min(end, 24_000));
    };
    let prompt: Message["content"] | undefined = userContent(input.prompt, input.images);
    let turn = 0, inputTokens = 0, outputTokens = 0;
    while (prompt !== undefined) {
      controller.signal.throwIfAborted();
      if (turn > 0 && typeof prompt === "string") live.input = inputMarker(`${operationId}:${turn}`, new Date().toISOString(), prompt);
      messages.push({ role: "user", content: prompt });
      const { text: raw, usage } = await reply({ ...config, model }, apiKey, messages, controller.signal, onText, effort);
      controller.signal.throwIfAborted();
      const text = raw.replaceAll(apiKey, "[redacted]");
      const tokensIn = usage?.prompt_tokens, tokensOut = usage?.completion_tokens;
      if (typeof tokensIn === "number" && Number.isSafeInteger(tokensIn) && tokensIn >= 0 &&
          typeof tokensOut === "number" && Number.isSafeInteger(tokensOut) && tokensOut >= 0 &&
          Number.isSafeInteger(inputTokens + outputTokens + tokensIn + tokensOut)) {
        inputTokens += tokensIn;
        outputTokens += tokensOut;
        await emit({ kind: "usage", value: { scope: "run", input: inputTokens, output: outputTokens, cacheRead: 0, cacheWrite: 0,
          total: inputTokens + outputTokens, cost: 0, contextTokens: null, contextWindow: null } });
      }
      controller.signal.throwIfAborted();
      messages.push({ role: "assistant", content: text });
      history.push({ id: `${operationId}:${turn}`, at: new Date().toISOString(), prompt, text, ...(turn > 0 ? { followUp: true } : {}) });
      turn++;
      live.partial = "";
      await save(historyPath(sessionDir), history);
      live.input = undefined;
      controller.signal.throwIfAborted();
      prompt = live.queue.shift();
    }
    live.accepting = false;
    receipt.outcome = { outcome: "finished", sessionId: operationId, error: null };
  } catch (error) {
    const message = controller.signal.aborted ? "模型请求已停止。" : replyError(error);
    // This provider has no child process or pending tool work once its request has settled.
    receipt.outcome = { outcome: controller.signal.reason?.name === "TimeoutError" ? "timed_out" : "failed", sessionId: null, error: message };
  } finally { live.accepting = false; clearTimeout(timer); }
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
        models: config ? [{ id: config.model, label: config.model, effort: config.reasoning ? { options: [...efforts], default: null } : null }] : [] } };
      const apiKey = await key();
      const error = !apiKey ? "请先填写 API Key。" : !config ? "请先填写模型 ID。" : null;
      if (id === "health") return { name, available: !error, supportsRunModel: true, complete: false, sandboxed: false, error };
      const input = args as unknown as Start;
      const { operationId } = input;
      const hash = digest(input);
      const path = receiptPath(operationId);
      const unavailable = error ?? (config && input.configurationRevision === digest(config) ? null : "模型设置已变化，请重新发起对话。")
        ?? (input.images?.length && !config?.images ? "此模型未启用图片输入。" : null)
        ?? (input.model && input.providerOptions?.model && input.model !== input.providerOptions.model ? "所选模型与本轮指定的模型冲突。" : null);
      const receipt: Receipt = { digest: hash, outcome: unavailable ? { outcome: "failed", sessionId: null, error: unavailable } : null };
      try { await save(path, receipt, true); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if ((await read<Receipt>(path))?.digest !== hash) throw new Error("模型请求与已有回执不一致。");
        return { operationId };
      }
      if (receipt.outcome || !config) return { operationId };
      const live: Live = { controller: new AbortController(), sessionDir: input.sessionDir, partial: "", at: new Date().toISOString(), queue: [], remaining: 10, accepting: true };
      operations.set(operationId, live);
      void run(input, config, apiKey, live, receipt).catch(error => console.error(JSON.stringify({ component: "direct", event: "run_settlement_failed", operationId, error: (error as { code?: string }).code ?? "failed" })));
      return { operationId };
    }
    if (id === "transcript") {
      const sessionDir = String(args.sessionDir), limit = Number(args.limit);
      const history = await read<Turn[]>(historyPath(sessionDir)) ?? [];
      const runId = typeof args.runId === "string" ? args.runId : undefined;
      const active = runId ? operations.get(runId) : undefined;
      const partial = active?.sessionDir === sessionDir && active.partial && active.accepting
        ? [{ kind: "text", id: runId, at: active.at, text: active.partial, partial: true }] : [];
      const completed = history.slice(-limit).flatMap(({ id, at, text, prompt, followUp }) => {
        const reply = { kind: "text", id, messageId: id, at, text };
        return followUp && typeof prompt === "string" ? [inputMarker(id, at, prompt), reply] : [reply];
      });
      const activeInput = active?.sessionDir === sessionDir ? active.input : undefined;
      const newInput = activeInput && !completed.some(item => item.id === activeInput.id) ? [activeInput] : [];
      return [...completed, ...newInput, ...partial].slice(-limit);
    }
    const operationId = String(args.operationId);
    if (id === "status") {
      const receipt = await read<Receipt>(receiptPath(operationId));
      return { operationId, outcome: receipt?.outcome ?? null, failure: !receipt?.outcome && !operations.has(operationId) };
    }
    if (id === "abort") { operations.get(operationId)?.controller.abort(); return { requested: true }; }
    if (id === "inject") {
      const live = operations.get(operationId);
      if (!live?.accepting || live.controller.signal.aborted || !live.remaining) throw new Error("当前无法排入更多后续消息。");
      if (typeof args.message !== "string" || !args.message.trim() || (args.images as Images)?.length) throw new Error("生成期间仅可追加文字。");
      live.queue.push(args.message);
      live.remaining--;
      return { accepted: true };
    }
    if (id === "release" && !operations.has(operationId)) return { released: true };
    throw new Error("模型操作仍在运行。");
  };
  return { result: await handle() };
});
