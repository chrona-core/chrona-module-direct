import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applicationCall, chrona, on, onDisconnect } from "chrona";
import { storage } from "chrona/storage";
import { settingsConfig } from "./settings.config";
import { efforts, modelSettings, ModelRequestError, reasoningEffort, reply, userContent, type Message, type ModelSettings } from "./model";

const name = "Direct model API";
const secretName = "direct_model_api";
type Images = Parameters<typeof userContent>[1];
type InputMarker = { kind: "user"; id: string; at: string; inputDigest: string };
type Live = { controller: AbortController; sessionDir: string; partial: string; at: string; input?: InputMarker; queue: string[]; remaining: number; accepting: boolean };
const operations = new Map<string, Live>();
const receipts = storage.resource("receipts", "sqlite")();
receipts.exec("CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, digest TEXT NOT NULL, outcome TEXT)");
onDisconnect(() => receipts.close());
type Start = { operationId: string; sessionDir: string; prompt: string; systemPrompt: string; model?: string; callbacks: string; deadline: string | null; configurationRevision?: string; images?: Images; providerOptions?: { model?: string; thinking?: unknown } };
type Outcome = { outcome: "finished" | "failed" | "timed_out"; sessionId: string | null; error: string | null; stopEvidence?: "provider_idle" };
type Turn = { id: string; at: string; prompt: Message["content"]; text: string; followUp?: true };
type Receipt = { digest: string; outcome: Outcome | null };

async function read<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
async function save(path: string, data: unknown) {
  const staging = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    await rename(staging, path);
  } finally { await rm(staging, { force: true }); }
}
function digest(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function inputMarker(id: string, at: string, text: string): InputMarker {
  return { kind: 'user', id: `${id}:user`, at, inputDigest: createHash('sha256').update(text).digest('hex') };
}
function readReceipt(id: string) {
  const row = receipts.query<{ digest: string; outcome: string | null }, [string]>("SELECT digest, outcome FROM receipts WHERE id = ?").get(id);
  return row && { digest: row.digest, outcome: row.outcome && JSON.parse(row.outcome) };
}
function historyPath(sessionDir: string) { return join(sessionDir, "direct.json"); }
// The kernel permits up to 41 characters per credential field.
function credentialField(baseUrl: string) { return `apiKey_${digest(baseUrl).slice(0, 32)}`; }
async function key(baseUrl: string) {
  try { return (await chrona.secret({ name: secretName })).value[credentialField(baseUrl)] ?? ""; }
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

async function settings(args: Record<string, unknown>, params: Record<string, unknown>) {
  const current = modelSettings(params);
  if (args.action === "test-connection") {
    if (!current.config) return { ok: false, message: current.error };
    try {
      await reply(current.config, await key(current.baseUrl), [{ role: "user", content: "Reply with OK." }], AbortSignal.timeout(12_000));
      return { ok: true, message: "模型连接测试通过" };
    } catch (error) { return { ok: false, message: replyError(error) }; }
  }
  if (args.action === "validate") {
    const input = args.input as { action?: string; values?: Record<string, unknown> } | undefined;
    if (input?.action !== "write" || !input.values) throw new Error("模型设置操作无效。");
    const next = modelSettings(input.values);
    if (!next.config) return { ok: false, message: next.error };
    if (current.baseUrl !== next.baseUrl && await key(current.baseUrl)) {
      return { ok: false, message: "请先清除旧 API Key，单独保存新地址后再填写新密钥。" };
    }
    return { ok: true, message: "模型设置有效。", credentialField: credentialField(next.baseUrl) };
  }
  if (args.action !== "read") throw new Error("模型设置操作无效。");
  const configured = !!await key(current.baseUrl);
  return { version: 1, values: params, managedCredentials: [secretName], sections: [{
    id: "model", title: "Model connection", validate: true, fields: [
      { key: "apiKey", kind: "secret", label: "API Key", secretName, secretField: credentialField(current.baseUrl), configured, allowClear: true, required: !current.config },
      { key: "model", kind: settingsConfig.model.type, label: "Model ID", required: true },
      { key: "baseUrl", kind: settingsConfig.baseUrl.type, label: "Base URL", placeholder: settingsConfig.baseUrl.default, immutableOnEdit: configured,
        description: "更换服务时，先清除旧密钥，单独保存新地址后再填写新密钥。" },
      { key: "images", kind: settingsConfig.images.type, label: "Image input", description: settingsConfig.images.description },
      { key: "reasoning", kind: settingsConfig.reasoning.type, label: "Reasoning effort", description: settingsConfig.reasoning.description },
      { key: "nonStreaming", kind: settingsConfig.nonStreaming.type, label: "Return replies all at once", description: settingsConfig.nonStreaming.description },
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
  try { receipts.run("UPDATE receipts SET outcome = ? WHERE id = ?", [JSON.stringify(receipt.outcome), operationId]); }
  finally { operations.delete(operationId); }
  await emit({ kind: "settled", operationId, outcome: receipt.outcome });
}

on("register", async ({ params }) => { await register(modelSettings(params).config); return {}; });
on("tool", async ({ id, args, params }) => {
  const handle = async () => {
    if (id === "settings") return settings(args, params);
    if (id === "health" || id === "inspect" || id === "start") {
      const current = modelSettings(params);
      const { config } = current;
      if (id === "inspect") return { query: "models", version: 1, data: { defaultModel: config?.model ?? null, nextCursor: null,
        models: config ? [{ id: config.model, label: config.model, effort: config.reasoning ? { options: [...efforts], default: null } : null }] : [] } };
      const apiKey = config ? await key(config.baseUrl) : "";
      const error = current.error ?? (apiKey ? null : "请先填写 API Key。");
      if (id === "health") return { name, available: !error, supportsRunModel: true, complete: false, sandboxed: false, error };
      const input = args as unknown as Start;
      const { operationId } = input;
      const hash = digest(input);
      const unavailable = error ?? (config && input.configurationRevision === digest(config) ? null : "模型设置已变化，请重新发起对话。")
        ?? (input.images?.length && !config?.images ? "此模型未启用图片输入。" : null)
        ?? (input.model && input.providerOptions?.model && input.model !== input.providerOptions.model ? "所选模型与本轮指定的模型冲突。" : null);
      const receipt: Receipt = { digest: hash, outcome: unavailable ? { outcome: "failed", sessionId: null, error: unavailable } : null };
      const inserted = receipts.run("INSERT INTO receipts VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING",
        [operationId, hash, receipt.outcome && JSON.stringify(receipt.outcome)]);
      if (!inserted.changes) {
        if (readReceipt(operationId)?.digest !== hash) throw new Error("模型请求与已有回执不一致。");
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
      const receipt = readReceipt(operationId);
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
