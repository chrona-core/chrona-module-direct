export type ModelSettings = { baseUrl: string; model: string };
export type Message = { role: "system" | "user" | "assistant"; content: string };
export const defaultBaseUrl = "https://api.openai.com/v1";

export function modelSettings(values: Record<string, unknown>): ModelSettings {
  const base = String(values.baseUrl ?? "").trim() || defaultBaseUrl;
  const model = String(values.model ?? "").trim();
  const url = URL.parse(base);
  const loopback = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && loopback)) || url.username || url.password || url.search || url.hash) {
    throw new Error("请输入 HTTPS Base URL。本机模型服务可以使用回环 HTTP 地址。");
  }
  if (!model || model.length > 500) throw new Error("请输入有效的模型 ID。");
  return { baseUrl: url.href.replace(/\/+$/, ""), model };
}

export class ModelRequestError extends Error {}

export async function reply(settings: ModelSettings, apiKey: string, messages: Message[], signal: AbortSignal) {
  if (!apiKey) throw new ModelRequestError("请先填写 API Key。");
  let response: Response;
  try {
    response = await fetch(`${settings.baseUrl}/chat/completions`, {
      method: "POST", redirect: "error", signal,
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: settings.model, messages }),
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
  const result = await response.json() as { choices?: { message?: { content?: unknown } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
  const text = result.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new ModelRequestError("模型服务没有返回文本回复。");
  return { text, usage: result.usage };
}
