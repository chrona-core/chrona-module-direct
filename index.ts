import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applicationCall, chrona, on, onDisconnect } from "chrona";
import { storage } from "chrona/storage";
import { settingsConfig } from "./preferences";
import { suggestedEfforts, modelSettings, ModelRequestError, reasoningEffort, reply, userContent, type Choice, type Message, type ModelSettings } from "./model";

const name = "Direct model API";
const secretName = "direct_model_api";
type Images = Parameters<typeof userContent>[1];
type InputMarker = { kind: "user"; id: string; at: string; inputDigest: string };
type Live = { controller: AbortController; sessionDir: string; images: boolean; accepted: number; partial: Choice[]; at: string; input?: InputMarker };
const operations = new Map<string, Live>();
const receipts = storage.resource("receipts", "sqlite")();
receipts.exec(`CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, digest TEXT NOT NULL, outcome TEXT);
  CREATE TABLE IF NOT EXISTS follow_ups (
    operationId TEXT NOT NULL, position INTEGER NOT NULL, inputDigest TEXT NOT NULL,
    prompt TEXT, state TEXT NOT NULL, error TEXT, PRIMARY KEY (operationId, position)
  )`);
onDisconnect(() => receipts.close());
type Start = { operationId: string; sessionDir: string; prompt: string; systemPrompt: string; model?: string; callbacks: string; deadline: string | null; configurationRevision?: string; images?: Images; providerOptions?: { model?: string; thinking?: unknown } };
type Outcome = { outcome: "finished" | "failed" | "timed_out"; sessionId: string | null; error: string | null };
type Turn = { id: string; at: string; prompt: Message["content"]; text: string; followUp?: true; thinking?: string; finishReason?: string | null; alternatives?: Choice[]; incomplete?: true };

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
function inputDigest(prompt: Message["content"]) {
  const text = typeof prompt === "string" ? prompt : prompt.find(part => part.type === "text")?.text ?? "";
  return createHash("sha256").update(text).digest("hex");
}
function inputMarker(id: string, at: string, prompt: Message["content"]): InputMarker {
  return { kind: "user", id: `${id}:user`, at, inputDigest: inputDigest(prompt) };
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
      const { error } = await reply(current.config, await key(current.baseUrl), [{ role: "user", content: "Reply with OK." }]);
      if (error) return { ok: false, message: error };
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

async function run(input: Start, config: ModelSettings, apiKey: string, live: Live) {
  let outcome: Outcome;
  let inFlightState = "unknown";
  const { controller } = live;
  const { operationId, sessionDir, callbacks } = input;
  const emit = (event: Record<string, unknown>) => applicationCall("runtime-callback.event", { callbackId: callbacks, event });
  const report = async (event: Record<string, unknown>) => {
    try { await emit(event); }
    catch (error) {
      console.error(JSON.stringify({ component: "direct", event: "callback_failed", operationId, kind: event.kind,
        error: (error as { code?: string })?.code ?? "failed" }));
    }
  };
  const timer = input.deadline ? setTimeout(() => controller.abort(new DOMException("Deadline reached", "TimeoutError")), Math.max(0, Date.parse(input.deadline) - Date.now())) : undefined;
  try {
    const history = await read<Turn[]>(historyPath(sessionDir)) ?? [];
    const messages: Message[] = input.systemPrompt ? [{ role: "system", content: input.systemPrompt }] : [];
    for (const turn of history) {
      if (!turn.incomplete) messages.push({ role: "user", content: turn.prompt }, { role: "assistant", content: turn.text });
    }
    const model = input.model || input.providerOptions?.model || config.model;
    const effort = reasoningEffort(config, input.providerOptions?.thinking);
    function redact(text: string, partial: boolean) {
      const masked = text.replaceAll(apiKey, "[redacted]");
      // A later SSE frame may complete a key split across frames.
      if (partial) for (let size = Math.min(masked.length, apiKey.length - 1); size > 0; size--) {
        if (masked.endsWith(apiKey.slice(0, size))) return masked.slice(0, -size);
      }
      return masked;
    }
    const visible = (choices: Choice[], partial: boolean) => choices.map(choice => ({ ...choice,
      text: redact(choice.text, partial), thinking: redact(choice.thinking, partial) }));
    let prompt = userContent(input.prompt, input.images);
    let inputTokens = 0, outputTokens = 0;
    for (let turn = 0; ; turn++) {
      controller.signal.throwIfAborted();
      const id = `${operationId}:${turn}`;
      live.at = new Date().toISOString();
      if (turn > 0) {
        const next = receipts.query<{ prompt: string }, [string, number]>(`UPDATE follow_ups SET state = 'running'
          WHERE operationId = ? AND position = ? AND state = 'queued' RETURNING prompt`).get(operationId, turn);
        if (!next) break;
        prompt = JSON.parse(next.prompt);
        live.input = inputMarker(id, live.at, prompt);
      }
      messages.push({ role: "user", content: prompt });
      const result = await reply({ ...config, model }, apiKey, messages, controller.signal,
        (_, choices) => { live.partial = visible(choices, true); }, effort);
      const { usage, error, interrupted } = result;
      const choices = visible(result.choices, interrupted);
      const answer = choices.length === 1 ? choices[0] : undefined;
      const text = answer?.text ?? "";
      history.push({ id, at: live.at, prompt, text, ...(turn > 0 && { followUp: true }),
        ...(answer?.thinking && { thinking: answer.thinking }), finishReason: answer?.finishReason,
        ...(choices.length > 1 && { alternatives: choices }), ...(error && { incomplete: true }) });
      await save(historyPath(sessionDir), history);
      live.partial = [];
      live.input = undefined;
      if (turn > 0) receipts.run("UPDATE follow_ups SET state = ?, error = ?, prompt = NULL WHERE operationId = ? AND position = ?",
        [interrupted ? "unknown" : error ? "failed" : "finished", error ?? null, operationId, turn]);
      for (const choice of choices) {
        if (choice.finishReason) await report({ kind: "raw", value: { turnId: id, index: choice.index, finish_reason: choice.finishReason } });
      }
      const tokensIn = usage?.prompt_tokens, tokensOut = usage?.completion_tokens;
      if (typeof tokensIn === "number" && Number.isSafeInteger(tokensIn) && tokensIn >= 0 &&
          typeof tokensOut === "number" && Number.isSafeInteger(tokensOut) && tokensOut >= 0 &&
          Number.isSafeInteger(inputTokens + outputTokens + tokensIn + tokensOut)) {
        inputTokens += tokensIn;
        outputTokens += tokensOut;
        await report({ kind: "usage", value: { scope: "run", input: inputTokens, output: outputTokens, cacheRead: 0, cacheWrite: 0,
          total: inputTokens + outputTokens, cost: 0, contextTokens: null, contextWindow: null } });
      }
      if (error) throw new ModelRequestError(error);
      messages.push({ role: "assistant", content: text });
    }
    outcome = { outcome: "finished", sessionId: operationId, error: null };
  } catch (error) {
    if (error instanceof ModelRequestError && !error.unknownResult) inFlightState = "failed";
    const message = controller.signal.aborted ? "模型请求已停止。" : replyError(error);
    outcome = { outcome: controller.signal.reason?.name === "TimeoutError" ? "timed_out" : "failed", sessionId: null, error: message };
  } finally {
    clearTimeout(timer);
    operations.delete(operationId);
  }
  receipts.transaction(() => {
    if (outcome.error) {
      receipts.run("UPDATE follow_ups SET state = ?, error = ? WHERE operationId = ? AND state = 'running'", [inFlightState, outcome.error, operationId]);
      const pending = receipts.run("UPDATE follow_ups SET state = 'not_sent', error = ? WHERE operationId = ? AND state = 'queued'", [outcome.error, operationId]);
      if (pending.changes) outcome.error += ` ${pending.changes} 条追问未发送。`;
    }
    receipts.run("UPDATE receipts SET outcome = ? WHERE id = ?", [JSON.stringify(outcome), operationId]);
  })();
  await emit({ kind: "settled", operationId, outcome });
}

function start(input: Start, config: ModelSettings | undefined, apiKey: string, error: string | null) {
  const { operationId } = input;
  const hash = digest(input);
  const unavailable = error ?? (config && input.configurationRevision === digest(config) ? null : "模型设置已变化，请重新发起对话。")
    ?? (input.images?.length && !config?.images ? "此模型未启用图片输入。" : null)
    ?? (input.model && input.providerOptions?.model && input.model !== input.providerOptions.model ? "所选模型与本轮指定的模型冲突。" : null);
  const failure: Outcome | null = unavailable ? { outcome: "failed", sessionId: null, error: unavailable } : null;
  const inserted = receipts.run("INSERT INTO receipts VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING",
    [operationId, hash, failure && JSON.stringify(failure)]);
  if (!inserted.changes) {
    const existing = receipts.query<{ digest: string }, [string]>("SELECT digest FROM receipts WHERE id = ?").get(operationId);
    if (existing?.digest !== hash) throw new Error("模型请求与已有回执不一致。");
    return { operationId };
  }
  if (failure || !config) return { operationId };
  const live: Live = { controller: new AbortController(), sessionDir: input.sessionDir, images: !!config.images, accepted: 0, partial: [], at: new Date().toISOString() };
  operations.set(operationId, live);
  void run(input, config, apiKey, live).catch(error => console.error(JSON.stringify({ component: "direct", event: "run_settlement_failed", operationId, error: (error as { code?: string }).code ?? "failed" })));
  return { operationId };
}

async function transcript(args: Record<string, unknown>) {
  const sessionDir = String(args.sessionDir), limit = Number(args.limit);
  const history = await read<Turn[]>(historyPath(sessionDir)) ?? [];
  const runId = typeof args.runId === "string" ? args.runId : undefined;
  const live = runId ? operations.get(runId) : undefined;
  const active = live?.sessionDir === sessionDir ? live : undefined;
  function blocks(id: string, at: string, choices: Choice[], partial = false) {
    return choices.flatMap(choice => {
      const messageId = choices.length > 1 ? `${id}:choice:${choice.index}` : id;
      const base = { kind: "text", at, messageId, ...(partial && { partial: true }) };
      return [
        ...(choice.thinking ? [{ ...base, id: partial ? runId : `${messageId}:thinking`, thinking: true, text: choice.thinking }] : []),
        ...(choice.text ? [{ ...base, id: partial ? runId : messageId, text: choice.text }] : []),
      ];
    });
  }
  const completed = history.flatMap(({ id, at, text, prompt, followUp, thinking, alternatives, finishReason }) => [
    ...(followUp ? [inputMarker(id, at, prompt)] : []),
    ...blocks(id, at, alternatives ?? [{ index: 0, text, thinking: thinking ?? "", finishReason: finishReason ?? null }]),
  ]);
  if (args.page) {
    const start = Number(args.cursor ?? 0);
    if (!Number.isSafeInteger(start) || start < 0 || start > completed.length) throw new Error("对话记录游标无效。");
    const end = start + limit;
    return { items: completed.slice(start, end), nextCursor: end < completed.length ? String(end) : null, gaps: [] };
  }
  const activeInput = active?.input;
  const newInput = activeInput && !completed.some(item => item.id === activeInput.id) ? [activeInput] : [];
  const partial = active && runId ? blocks(runId, active.at, active.partial, true) : [];
  return [...completed, ...newInput, ...partial].slice(-limit);
}

async function handleTool(id: string, args: Record<string, unknown>, params: Record<string, unknown>) {
  if (id === "settings") return settings(args, params);
  if (id === "health" || id === "inspect" || id === "start") {
    const current = modelSettings(params);
    const { config } = current;
    if (id === "inspect") return { query: "models", version: 1, data: { defaultModel: config?.model ?? null, nextCursor: null,
      models: config ? [{ id: config.model, label: config.model, effort: config.reasoning ? { options: suggestedEfforts, default: null } : null }] : [] } };
    const apiKey = config ? await key(config.baseUrl) : "";
    const error = current.error ?? (apiKey ? null : "请先填写 API Key。");
    if (id === "health") return { name, available: !error, supportsRunModel: true, complete: false, sandboxed: false, error };
    return start(args as unknown as Start, config, apiKey, error);
  }
  if (id === "transcript") return transcript(args);
  const operationId = String(args.operationId);
  if (id === "status") {
    const row = receipts.query<{ outcome: string | null }, [string]>("SELECT outcome FROM receipts WHERE id = ?").get(operationId);
    const outcome = row?.outcome ? JSON.parse(row.outcome) as Outcome : null;
    const failure = !outcome && !operations.has(operationId);
    // A missing process is not proof of external completion. Inspect only; never resend.
    const followUps = receipts.query<{ position: number; inputDigest: string; state: string; error: string | null }, [string]>(
      "SELECT position, inputDigest, state, error FROM follow_ups WHERE operationId = ? ORDER BY position").all(operationId).map(item => {
      if (!failure || !["queued", "running"].includes(item.state)) return item;
      return { ...item, state: item.state === "queued" ? "not_sent" : "unknown", error: "原执行已中断，未自动重发。" };
    });
    return { operationId, outcome, failure, ...(followUps.length && { followUps }) };
  }
  if (id === "abort") { operations.get(operationId)?.controller.abort(); return { requested: true }; }
  if (id === "inject") {
    const live = operations.get(operationId);
    if (!live || live.controller.signal.aborted) throw new Error("当前无法排入更多后续消息。");
    const message = args.message ?? "", images = args.images as Images;
    if (typeof message !== "string" || (!message.trim() && !images?.length)) throw new Error("请提供追问文字或图片。");
    if (images?.length && !live.images) throw new Error("此模型未启用图片输入。");
    const prompt = userContent(message, images);
    receipts.run("INSERT INTO follow_ups (operationId, position, inputDigest, prompt, state) VALUES (?, ?, ?, ?, 'queued')",
      [operationId, live.accepted + 1, inputDigest(prompt), JSON.stringify(prompt)]);
    live.accepted++;
    return { accepted: true };
  }
  if (id === "release" && !operations.has(operationId)) return { released: true };
  throw new Error("模型操作仍在运行。");
}

on("register", async ({ params }) => { await register(modelSettings(params).config); return {}; });
on("tool", async ({ id, args, params }) => ({ result: await handleTool(id, args, params) }));
