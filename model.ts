import { settingsConfig } from "./settings.config";

type Image = { mime: string; base64: string };
type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
export type Message = { role: "system" | "user" | "assistant"; content: string | Part[] };
export const efforts = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;
type Effort = typeof efforts[number];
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
  if (!model || model.length > 500) return { baseUrl, error: "请输入有效的模型 ID。" };
  const config: ModelSettings = { baseUrl, model, ...(values.images === true && { images: true }),
    ...(values.reasoning === true && { reasoning: true }), ...(values.nonStreaming === true && { nonStreaming: true }) };
  return { baseUrl, config };
}

export function userContent(text: string, images: Image[] = []): Message["content"] {
  if (!images.length) return text;
  return [{ type: "text", text }, ...images.map(({ mime, base64 }): Part => ({ type: "image_url", image_url: { url: `data:${mime};base64,${base64}` } }))];
}

export function reasoningEffort(settings: ModelSettings, value: unknown): Effort | undefined {
  if (value === undefined) return undefined;
  if (!settings.reasoning || !efforts.includes(value as Effort)) throw new ModelRequestError("此模型未启用所选思考强度。");
  return value as Effort;
}

export class ModelRequestError extends Error {}
type Usage = { prompt_tokens?: number; completion_tokens?: number };
type Chunk = { choices?: { index?: number; delta?: { content?: unknown }; finish_reason?: string | null }[]; usage?: Usage; error?: unknown };

async function streamReply(body: ReadableStream<Uint8Array<ArrayBuffer>>, onText?: (text: string) => void) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "", text = "", finished = false;
  let usage: Usage | undefined;
  function event(frame: string) {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n").trim();
    if (!data) return false;
    if (data === "[DONE]") { finished = true; return true; }
    const chunk = JSON.parse(data) as Chunk;
    if (chunk.error) throw new ModelRequestError("模型服务在生成中返回错误。");
    const choice = chunk.choices?.find(item => (item.index ?? 0) === 0);
    if (typeof choice?.delta?.content === "string") {
      text += choice.delta.content;
      onText?.(text);
    }
    if (choice?.finish_reason) finished = true;
    if (chunk.usage) usage = chunk.usage;
    return false;
  }
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        if (buffer.trim()) event(buffer);
        break;
      }
      buffer += next.value;
      let boundary: RegExpMatchArray | null;
      while ((boundary = buffer.match(/\r?\n\r?\n/)) !== null) {
        const end = boundary.index!;
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + boundary[0].length);
        if (event(frame)) return { text, usage };
      }
    }
    if (!finished) throw new ModelRequestError("模型回复在结束前断开。");
    return { text, usage };
  } finally {
    try { await reader.cancel(); }
    catch (error) {
      console.error(JSON.stringify({ component: "direct", event: "stream_cancel_failed", error: error instanceof Error ? error.name : "failed" }));
    } finally { reader.releaseLock(); }
  }
}

export async function reply(settings: ModelSettings, apiKey: string, messages: Message[], signal: AbortSignal,
  onText?: (text: string) => void, effort?: Effort) {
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
    if (signal.aborted) throw error;
    throw new ModelRequestError("无法连接模型服务，请检查 Base URL 和网络。");
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) throw new ModelRequestError("模型服务拒绝认证，请检查 API Key 和模型权限。");
    if (response.status === 404) throw new ModelRequestError("模型或接口不存在，请检查 Base URL 和模型 ID。");
    throw new ModelRequestError(`模型服务返回 HTTP ${response.status}。`);
  }
  const result = response.body && response.headers.get("content-type")?.includes("text/event-stream")
    ? await streamReply(response.body, onText)
    : await response.json().then((value: { choices?: { message?: { content?: unknown } }[]; usage?: Usage }) => ({ text: value.choices?.[0]?.message?.content, usage: value.usage }));
  if (typeof result.text !== "string" || !result.text.trim()) throw new ModelRequestError("模型服务没有返回文本回复。");
  return { text: result.text, usage: result.usage };
}
