import { expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const key = "offline-fixture-key";
const event = (value: object | string) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\r\n\r\n`;
const delta = (content: string) => event({ choices: [{ index: 0, delta: { content } }] });
const done = event({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } }) + event("[DONE]");

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
  for (let i = 0; i < 150; i++) {
    const value = await read();
    if (ready(value)) return value;
    await Bun.sleep(10);
  }
  throw new Error("Direct fixture deadline");
}

test("[DIRECT-001] [DIRECT-002] [DIRECT-003] [DIRECT-004] Direct streams, sends images and effort, and queues a follow-up without replaying the original request", async () => {
  let credential = key;
  const data = await mkdtemp(join(tmpdir(), "chrona-direct-test-"));
  const sessionDir = join(data, "session");
  await mkdir(sessionDir);
  const requests: any[] = [];
  const callbacks: any[] = [];
  const finishFirst = Promise.withResolvers<void>();
  const finishBlocked = Promise.withResolvers<void>();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    expect(new URL(request.url).pathname).toBe("/v1/chat/completions");
    expect(request.headers.get("authorization")).toBe(`Bearer ${key}`);
    const body = await request.json();
    requests.push(body);
    if (body.messages.at(-1).content === "Reply with OK.") return Response.json({ choices: [{ message: { content: "OK" } }] });
    const first = Array.isArray(body.messages.at(-1).content);
    const cut = body.messages.at(-1).content === "break the stream";
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({ async start(stream) {
      const bytes = encoder.encode(delta(first ? "Streaming 你" : "Follow-up"));
      stream.enqueue(bytes.slice(0, 12));
      stream.enqueue(bytes.slice(12));
      if (first) {
        await finishFirst.promise;
        stream.enqueue(encoder.encode(delta("好")));
      }
      if (body.messages.at(-1).content === "block until stopped") await finishBlocked.promise;
      if (!cut) stream.enqueue(encoder.encode(done));
      stream.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  } });
  let registration: any;
  const handlers = new Map<string, (args?: any) => Promise<any>>();
  mock.module("chrona", () => ({
    chrona: { paths: { data }, secret: async () => ({ value: { apiKey: credential } }) },
    applicationCall: async (name: string, args: unknown) => {
      if (name === "agent.register") registration = args;
      else callbacks.push(args);
    },
    on: (name: string, handler: (args?: any) => Promise<any>) => handlers.set(name, handler),
  }));
  try {
    await import("./index");
    const tool = async (id: string, args: object = {}) => (await handlers.get("tool")!({ id, args })).result;
    await handlers.get("activated")!();
    expect(registration.capabilities.images).toBe(false);
    const baseUrl = new URL("/v1", server.url).href;
    await tool("settings", { action: "write", values: { model: "fixture", baseUrl, images: true, reasoning: true } });
    expect(registration.capabilities.images).toBe(true);
    expect((await tool("inspect")).data.models[0].effort.options).toContain("high");
    expect((await tool("settings", { action: "test-connection" })).ok).toBe(true);
    const operationId = "first";
    const input = { operationId, sessionDir, prompt: "Describe the image", systemPrompt: "Be brief", callbacks: crypto.randomUUID(), deadline: null,
      configurationRevision: registration.configuration.revision, providerOptions: { model: "override", thinking: "high" },
      images: [{ mime: "image/png", base64: "Zml4dHVyZQ==" }] };
    expect(await tool("start", input)).toEqual({ operationId });
    const transcript = () => tool("transcript", { sessionDir, runId: operationId, limit: 10 });
    expect(await until(transcript, items => !!items.at(-1)?.partial)).toMatchObject([{ text: "Streaming 你", partial: true }]);
    expect(await tool("inject", { operationId, message: "Now summarize" })).toEqual({ accepted: true });
    expect(requests).toHaveLength(2);
    finishFirst.resolve();
    const status = (id: string) => until(() => tool("status", { operationId: id }), value => !!value.outcome);
    expect((await status(operationId)).outcome.outcome).toBe("finished");
    expect(requests).toHaveLength(3);
    expect(requests[1]).toMatchObject({ model: "override", stream: true, reasoning_effort: "high", messages: [
      { role: "system", content: "Be brief" }, { role: "user", content: [
        { type: "text", text: "Describe the image" }, { type: "image_url", image_url: { url: "data:image/png;base64,Zml4dHVyZQ==" } },
      ] },
    ] });
    expect(requests[2].messages).toEqual([...requests[1].messages, { role: "assistant", content: "Streaming 你好" }, { role: "user", content: "Now summarize" }]);
    expect(await transcript()).toMatchObject([
      { kind: "text", text: "Streaming 你好" }, { kind: "user", inputDigest: expect.stringMatching(/^[a-f0-9]{64}$/) }, { kind: "text", text: "Follow-up" },
    ]);
    expect(callbacks.filter(({ event }) => event.kind === "usage").map(({ event }) => event.value.total)).toEqual([10, 20]);
    await tool("start", input);
    expect(requests).toHaveLength(3);
    await tool("start", { ...input, operationId: "cut", images: [], prompt: "break the stream" });
    expect((await status("cut")).outcome.outcome).toBe("failed");
    expect((await transcript()).filter((item: { kind: string }) => item.kind === "text").map((item: { text: string }) => item.text)).toEqual(["Streaming 你好", "Follow-up"]);
    await tool("start", { ...input, operationId: "abort", images: [], prompt: "block until stopped" });
    await until(async () => requests.length, length => length === 5);
    expect(await tool("inject", { operationId: "abort", message: "Do not send" })).toEqual({ accepted: true });
    expect(await tool("abort", { operationId: "abort" })).toEqual({ requested: true });
    expect((await status("abort")).outcome.outcome).toBe("failed");
    expect(requests).toHaveLength(5);
    const revision = registration.configuration.revision;
    await tool("settings", { action: "write", values: { model: "fixture", baseUrl, nonStreaming: true } });
    expect(registration.configuration.revision).not.toBe(revision);
    expect(registration.capabilities.images).toBe(false);
    const move = { action: "write", values: { model: "fixture", baseUrl: "https://other.example/v1" } };
    expect((await tool("settings", { action: "validate", input: move })).ok).toBe(false);
    await expect(tool("settings", move)).rejects.toThrow("API Key");
    credential = "";
    expect((await tool("settings", move)).values.baseUrl).toBe(move.values.baseUrl);
    expect((await tool("health")).available).toBe(false);
    await tool("settings", { action: "write", values: { model: "fixture", baseUrl, nonStreaming: true } });
    credential = key;
    expect((await tool("inspect")).data.models[0].effort).toBeNull();
    expect((await tool("settings", { action: "test-connection" })).ok).toBe(true);
    expect(requests.at(-1)).not.toHaveProperty("stream");
    expect(requests.at(-1)).not.toHaveProperty("stream_options");
  } finally {
    finishFirst.resolve();
    finishBlocked.resolve();
    server.stop(true);
    await rm(data, { recursive: true, force: true });
    mock.restore();
  }
});
