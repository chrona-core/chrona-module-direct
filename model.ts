import { settingsConfig } from "./preferences";

type Image = { mime: string; base64: string };
type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
export type Message = { role: "system" | "user" | "assistant"; content: string | Part[] };
export const suggestedEfforts = ["none", "minimal", "low", "medium", "high", "xhigh"];
export type ModelSettings = { baseUrl: string; model: string; images?: boolean; reasoning?: boolean; nonStreaming?: boolean };

export function modelSettings(values: Record<string, unknown>) {
  const base = String(values.baseUrl ?? "").trim() || settingsConfig.baseUrl.default;
  const model = String(values.model ?? "").trim();
  const url = URL.parse(base);
  const loopback = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && loopback)) || url.username || url.password || url.search || url.hash) {
    return { baseUrl: base, error: "请输入 HTTPS Base URL。本机模型服务可以使用回环 HTTP 地址。" };
  }
  const baseUrl = url.href.replace(/\/+$/, "");
  if (!model) return { baseUrl, error: "请输入有效的模型 ID。" };
  const config: ModelSettings = { baseUrl, model, ...(values.images === true && { images: true }),
    ...(values.reasoning === true && { reasoning: true }), ...(values.nonStreaming === true && { nonStreaming: true }) };
  return { baseUrl, config };
}

export function userContent(text: string, images: Image[] = []): Message["content"] {
  if (!images.length) return text;
  return [{ type: "text", text }, ...images.map(({ mime, base64 }): Part => ({ type: "image_url", image_url: { url: `data:${mime};base64,${base64}` } }))];
}

export function reasoningEffort(settings: ModelSettings, value: unknown) {
  if (value === undefined) return undefined;
  if (!settings.reasoning || typeof value !== "string" || !value.trim()) throw new ModelRequestError("此模型未启用所选思考强度。");
  return value;
}

export class ModelRequestError extends Error {
  constructor(message: string, readonly unknownResult = false) { super(message); }
}
type Usage = { prompt_tokens?: number; completion_tokens?: number };
type Fragment = { content?: unknown; reasoning_content?: unknown; reasoning?: unknown; refusal?: unknown; tool_calls?: unknown; function_call?: unknown };
type Chunk = { choices?: { index?: number; delta?: Fragment; message?: Fragment; finish_reason?: string | null }[]; usage?: Usage; error?: unknown };
export type Choice = { index: number; text: string; thinking: string; finishReason: string | null };

function append(choice: Choice, fragment: Fragment) {
  const reasoning = fragment.reasoning_content ?? fragment.reasoning;
  if (typeof reasoning === "string") choice.thinking += reasoning;
  let unsupported = !!(fragment.tool_calls || fragment.function_call);
  const { content } = fragment;
  if (typeof content === "string") choice.text += content;
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === "string") choice.text += part;
      else if ((part?.type === "text" || part?.type === "output_text" || part?.type === undefined) && typeof part?.text === "string") choice.text += part.text;
      else if (part?.type === "reasoning_text" && typeof part.text === "string") choice.thinking += part.text;
      else if (part?.type === "refusal" && typeof part.refusal === "string") choice.text += part.refusal;
      else unsupported = true;
    }
  } else if (content != null) unsupported = true;
  if (typeof fragment.refusal === "string") choice.text += fragment.refusal;
  return unsupported;
}

async function streamReply(body: ReadableStream<Uint8Array<ArrayBuffer>>, consume: (chunk: Chunk) => void) {
  let buffer = "";
  function event(frame: string) {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n").trim();
    if (!data) return false;
    if (data === "[DONE]") return true;
    consume(JSON.parse(data));
    return false;
  }
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let boundary: RegExpMatchArray | null;
    while ((boundary = buffer.match(/\r?\n\r?\n/)) !== null) {
      const end = boundary.index!;
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + boundary[0].length);
      if (event(frame)) return true;
    }
  }
  return !!buffer.trim() && event(buffer);
}

export async function reply(settings: ModelSettings, apiKey: string, messages: Message[], signal?: AbortSignal,
  onText?: (text: string, choices: Choice[]) => void, effort?: string) {
  if (!apiKey) throw new ModelRequestError("请先填写 API Key。");
  let response: Response;
  try {
    response = await fetch(`${settings.baseUrl}/chat/completions`, {
      method: "POST", redirect: "error", signal,
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: settings.model, messages, ...(effort && { reasoning_effort: effort }),
        ...(!settings.nonStreaming && { stream: true, stream_options: { include_usage: true } }) }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ModelRequestError("无法连接模型服务，请检查 Base URL 和网络。", true);
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) throw new ModelRequestError("模型服务拒绝认证，请检查 API Key 和模型权限。");
    if (response.status === 404) throw new ModelRequestError("模型或接口不存在，请检查 Base URL 和模型 ID。");
    throw new ModelRequestError(`模型服务返回 HTTP ${response.status}。`);
  }
  const byIndex = new Map<number, Choice>();
  let usage: Usage | undefined, error: string | undefined;
  let unsupported = false, interrupted = false;
  function consume(chunk: Chunk) {
    if (chunk.usage) usage = chunk.usage;
    for (const [position, item] of (chunk.choices ?? []).entries()) {
      const index = item.index ?? position;
      const choice = byIndex.get(index) ?? { index, text: "", thinking: "", finishReason: null };
      byIndex.set(index, choice);
      if (typeof item.finish_reason === "string" && item.finish_reason) choice.finishReason = item.finish_reason.replaceAll(apiKey, "[redacted]");
      if (append(choice, item.delta ?? item.message ?? {})) unsupported = true;
    }
    if (onText && chunk.choices?.length) {
      const choices = [...byIndex.values()];
      onText(choices.map(choice => choice.text).join("\n\n"), choices);
    }
    if (chunk.error) throw new ModelRequestError("模型服务在生成中返回错误。");
  }
  try {
    if (response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
      const done = await streamReply(response.body, consume);
      interrupted = !done && (!byIndex.size || [...byIndex.values()].some(choice => !choice.finishReason));
    } else consume(await response.json() as Chunk);
  } catch (cause) {
    if (!byIndex.size) throw cause;
    if (cause instanceof ModelRequestError) error = cause.message;
    else interrupted = true;
  }
  if (interrupted) error = "模型回复在结束前断开。";
  const choices = [...byIndex.values()].sort((a, b) => a.index - b.index);
  const text = choices.map(choice => choice.text).join("\n\n");
  const reasons = choices.map(choice => choice.finishReason).filter(reason => reason && reason !== "stop");
  if (reasons.length) error = [error, `模型未正常完成（finish_reason: ${reasons.join(", ")}）。`].filter(Boolean).join(" ");
  else if (unsupported) error ??= "模型返回了不支持的内容，已保留可展示部分。";
  else if (!text.trim()) error ??= choices.some(choice => choice.thinking) ? "模型只返回了思考内容，未给出回答。" : "模型服务没有返回文本回复。";
  else if (choices.length > 1) error ??= "模型返回了多个候选，未自动选择续聊内容。";
  return { text, choices, finishReason: choices.length === 1 ? choices[0].finishReason : null, usage, error, interrupted };
}
