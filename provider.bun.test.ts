import { expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { settingsConfig } from "./preferences";
import { modelSettings, reasoningEffort, reply } from "./model";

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

test("[DIRECT-003] [DIRECT-005] Direct does not cap model IDs or restrict enabled effort to suggestions", () => {
  const model = "long-id".repeat(100);
  const config = modelSettings({ model, reasoning: true }).config;
  expect(config?.model === model).toBe(true);
  expect(reasoningEffort(config!, "adaptive")).toBe("adaptive");
  expect(() => reasoningEffort({ ...config!, reasoning: false }, "adaptive")).toThrow();
  expect(() => reasoningEffort(config!, " ")).toThrow();
});

test("[DIRECT-002] JSON and SSE retain text, usage, visible reasoning, alternatives and finish reasons", async () => {
  let response: Response;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => response });
  try {
    for (const stream of [true, false]) {
      const read = (choices: object[]) => {
        const result = { choices, usage: { prompt_tokens: 7, completion_tokens: 3 } };
        response = stream ? new Response(event(result) + event("[DONE]"), { headers: { "content-type": "text/event-stream" } }) : Response.json(result);
        return reply({ model: "fixture", baseUrl: server.url.origin, nonStreaming: !stream }, key, [], new AbortController().signal);
      };
      const field = stream ? "delta" : "message";
      for (const finishReason of ["stop", "length", "content_filter", "tool_calls", "custom"]) {
        const result = await read([{ index: 0, [field]: { content: "existing" }, finish_reason: finishReason }]);
        expect(result).toMatchObject({ text: "existing", finishReason, usage: { completion_tokens: 3 } });
      }
      const result = await read([
        { index: 1, [field]: { content: [{ type: "text", text: "second" }, { type: "text", text: "!" }] }, finish_reason: "length" },
        { index: 0, [field]: { reasoning_content: "thought", content: "first" }, finish_reason: "stop" },
      ]);
      expect(result.choices).toMatchObject([
        { index: 0, text: "first", thinking: "thought", finishReason: "stop" },
        { index: 1, text: "second!", finishReason: "length" },
      ]);
      expect(await read([{ [field]: { reasoning_content: "thinking only" }, finish_reason: "length" }]))
        .toMatchObject({ text: "", finishReason: "length", choices: [{ thinking: "thinking only" }] });
    }
  } finally { server.stop(true); }
});

test("[DIRECT-001] [DIRECT-002] [DIRECT-003] [DIRECT-004] [DIRECT-005] Direct binds credentials to the configured endpoint, reloads settings and streams conversation turns", async () => {
  const credentials: Record<string, string> = { apiKey: "unbound-legacy-key" };
  const data = await mkdtemp(join(tmpdir(), "chrona-direct-test-"));
  const sessionDir = join(data, "session");
  await mkdir(sessionDir);
  const requests: any[] = [];
  const callbacks: any[] = [];
  const finishFirst = Promise.withResolvers<void>();
  const finishBlocked = Promise.withResolvers<void>();
  let respond: ((body: any) => Response) | undefined;
  let failUsage = false;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    expect(new URL(request.url).pathname).toBe("/v1/chat/completions");
    if (request.headers.get("authorization") !== `Bearer ${key}`) return new Response(null, { status: 401 });
    const body = await request.json();
    requests.push(body);
    if (respond) return respond(body);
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
  let otherRequests = 0;
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    otherRequests++;
    if (request.headers.get("authorization") !== "Bearer new-fixture-key") return new Response(null, { status: 401 });
    return Response.json({ choices: [{ message: { content: "OK" } }] });
  } });
  let registration: any;
  const handlers = new Map<string, (args?: any) => Promise<any>>();
  const previous = { CHRONA_DATA: process.env.CHRONA_DATA, CHRONA_RESOURCES: process.env.CHRONA_RESOURCES };
  const packageRoot = process.env.CHRONA_TEST_PACKAGE;
  let disconnect: () => void;
  mock.module("chrona", () => ({
    defineModule: <T>(config: T) => config,
    onDisconnect: (handler: () => void) => { disconnect = handler; },
    chrona: { paths: { data }, secret: async ({ name }: { name: string }) => {
      expect(name).toBe("direct_model_api");
      return { value: credentials };
    } },
    applicationCall: async (name: string, args: unknown) => {
      if (name === "agent.register") registration = args;
      else if (failUsage && (args as any).event.kind === "usage") throw new Error("offline accounting");
      else callbacks.push(args);
    },
    on: (name: string, handler: (args?: any) => Promise<any>) => handlers.set(name, handler),
  }));
  try {
    const storage = packageRoot
      ? (await Bun.file(join(packageRoot, "module.json")).json()).storage
      : (await import("./module.config")).default.data.storage;
    process.env.CHRONA_DATA = data;
    process.env.CHRONA_RESOURCES = JSON.stringify(storage);
    await import(packageRoot ? join(packageRoot, "index.ts") : "./index");
    const defaults = Object.fromEntries(Object.entries(settingsConfig).map(([key, spec]) => [key, spec.default]));
    let params = defaults;
    const publish = async (values: object) => {
      params = { ...defaults, ...values };
      await handlers.get("register")!({ params });
    };
    const tool = async (id: string, args: object = {}) => (await handlers.get("tool")!({ id, args, params })).result;
    const validate = (values: object) => tool("settings", { action: "validate", input: { action: "write", values } });
    const testConnection = () => tool("settings", { action: "test-connection" });
    await publish({});
    expect(registration.capabilities.images).toBe(false);
    expect((await tool("inspect")).data.models).toEqual([]);
    expect(await testConnection()).toMatchObject({ ok: false, message: expect.stringContaining("模型 ID") });
    const baseUrl = new URL("/v1", server.url).href;
    const initial = { model: "fixture", baseUrl, images: true, reasoning: true };
    expect((await validate({ ...initial, baseUrl: "http://example.invalid/v1" })).ok).toBe(false);
    const first = await validate(initial);
    expect(first.ok).toBe(true);
    expect(first.credentialField).toMatch(/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/);
    credentials[first.credentialField] = "wrong-fixture-key";
    expect((await validate(initial)).ok).toBe(true);
    await publish(initial);
    expect((await tool("health")).available).toBe(true);
    expect(await testConnection()).toMatchObject({ ok: false, message: expect.stringContaining("拒绝认证") });
    const view = await tool("settings", { action: "read" });
    expect(view.values).toEqual({ ...defaults, ...initial });
    expect(JSON.stringify(view)).not.toContain("wrong-fixture-key");
    expect(view.sections[0].fields[0]).toMatchObject({ secretField: first.credentialField, configured: true, allowClear: true });
    expect(view.sections[0].fields.find((field: any) => field.key === "baseUrl").immutableOnEdit).toBe(true);
    credentials[first.credentialField] = key;
    expect(registration.capabilities.images).toBe(true);
    expect((await tool("inspect")).data.models[0].effort.options).toContain("high");
    expect((await testConnection()).ok).toBe(true);
    const operationId = "first";
    const input = { operationId, sessionDir, prompt: "Describe the image", systemPrompt: "Be brief", callbacks: crypto.randomUUID(), deadline: null,
      configurationRevision: registration.configuration.revision, providerOptions: { model: "override", thinking: "high" },
      images: [{ mime: "image/png", base64: "Zml4dHVyZQ==" }] };
    expect(await tool("start", input)).toEqual({ operationId });
    const transcript = () => tool("transcript", { sessionDir, runId: operationId, limit: 10 });
    expect(await until(transcript, items => !!items.at(-1)?.partial)).toMatchObject([{ text: "Streaming 你", partial: true }]);
    expect(await tool("start", input)).toEqual({ operationId });
    expect(await tool("status", { operationId })).toEqual({ operationId, outcome: null, failure: false });
    await expect(tool("release", { operationId })).rejects.toThrow("仍在运行");
    expect(await tool("inject", { operationId, message: "Now summarize" })).toEqual({ accepted: true });
    expect(requests).toHaveLength(2);
    finishFirst.resolve();
    const status = (id: string) => until(() => tool("status", { operationId: id }), value => !!value.outcome);
    expect((await status(operationId)).outcome.outcome).toBe("finished");
    await expect(tool("inject", { operationId, message: "Too late" })).rejects.toThrow("当前无法排入");
    expect(await tool("release", { operationId })).toEqual({ released: true });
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
    await expect(tool("start", { ...input, prompt: "different" })).rejects.toThrow("回执不一致");
    await tool("start", { ...input, operationId: "cut", images: [], prompt: "break the stream" });
    expect((await status("cut")).outcome.outcome).toBe("failed");
    expect((await transcript()).at(-1)).toMatchObject({ kind: "text", text: "Follow-up", id: "cut:0" });
    await tool("start", { ...input, operationId: "abort", images: [], prompt: "block until stopped" });
    await until(async () => requests.length, length => length === 5);
    expect(await tool("inject", { operationId: "abort", message: "Do not send" })).toEqual({ accepted: true });
    expect(await tool("abort", { operationId: "abort" })).toEqual({ requested: true });
    expect((await status("abort")).outcome.outcome).toBe("failed");
    expect((await status("abort")).followUps).toMatchObject([{ state: "not_sent" }]);
    expect(requests).toHaveLength(5);

    const run = (operationId: string) => tool("start", { ...input, operationId, images: [], prompt: operationId });
    const sse = (frames: string) => new Response(frames, { headers: { "content-type": "text/event-stream" } });
    for (const stream of [true, false]) for (const reason of ["length", "content_filter", "stop"]) {
      const id = `${stream}-${reason}`;
      const choice = { [stream ? "delta" : "message"]: { content: `answer ${id}` }, finish_reason: reason };
      respond = () => stream ? sse(event({ choices: [choice] }) + done) : Response.json({ choices: [choice] });
      await run(id);
      const { outcome } = await status(id);
      expect(outcome.outcome).toBe(reason === "stop" ? "finished" : "failed");
      if (reason !== "stop") expect(outcome.error).toContain(reason);
      expect((await transcript()).at(-1)).toMatchObject({ text: `answer ${id}` });
      expect(callbacks).toContainEqual(expect.objectContaining({ event: { kind: "raw", value: { turnId: `${id}:0`, index: 0, finish_reason: reason } } }));
    }
    const long = "你".repeat(24001) + "🎉";
    let close!: ReadableStreamDefaultController<Uint8Array>;
    const encode = (s: string) => new TextEncoder().encode(s);
    respond = () => new Response(new ReadableStream({ start(controller) {
      close = controller;
      controller.enqueue(encode(delta(long + key.slice(0, -1))));
    } }), { headers: { "content-type": "text/event-stream" } });
    await run("long");
    const live = () => tool("transcript", { sessionDir, runId: "long", limit: 1 });
    expect((await until(live, items => items[0]?.partial))[0].text === long).toBe(true);
    for (let i = 0; i < 11; i++) await tool("inject", { operationId: "long", message: `queued-${i}` });
    expect((await tool("status", { operationId: "long" })).followUps.every((item: any) => item.state === "queued")).toBe(true);
    const count = requests.length;
    close.enqueue(encode(delta(key.at(-1)!) + event({ choices: [{ delta: {}, finish_reason: "length" }] }) + done));
    close.close();
    const stopped = await status("long");
    expect(stopped.followUps).toHaveLength(11);
    expect(stopped.followUps.every((item: any) => item.state === "not_sent")).toBe(true);
    expect(stopped.outcome.error).toContain("length");
    expect(requests).toHaveLength(count);
    expect((await live())[0].text === long + "[redacted]").toBe(true);

    respond = () => sse(delta("saved") + done);
    failUsage = true;
    await run("image");
    await tool("inject", { operationId: "image", images: input.images });
    expect((await status("image"))).toMatchObject({ outcome: { outcome: "finished" }, followUps: [{ state: "finished" }] });
    failUsage = false;
    expect(requests.at(-1).messages.at(-1).content[1].type).toBe("image_url");
    expect(requests.at(-1).messages.some((item: any) => item.content === "long" || item.content === "break the stream")).toBe(false);
    expect((await transcript()).at(-2)).toMatchObject({ kind: "user" });
    respond = () => Response.json({ choices: [{ message: { reasoning_content: "still thinking" }, finish_reason: "length" }] });
    await run("thinking");
    expect((await status("thinking")).outcome.error).toContain("length");
    expect((await transcript()).at(-1)).toMatchObject({ thinking: true, text: "still thinking" });
    expect(await testConnection()).toMatchObject({ ok: false, message: expect.stringContaining("length") });
    respond = () => sse(event({ choices: [
      { index: 1, delta: { content: "B" } }, { index: 0, delta: { content: [{ type: "text", text: "A" }] } },
    ] }) + event({ choices: [{ index: 0, delta: { content: "1" }, finish_reason: "stop" },
      { index: 1, delta: { content: "2" }, finish_reason: "stop" }] }) + done);
    await run("alternatives");
    expect((await status("alternatives")).outcome.error).toContain("多个候选");
    expect((await transcript()).slice(-2)).toMatchObject([{ text: "A1" }, { text: "B2" }]);
    const pages = [];
    let cursor: string | null = null;
    do {
      const page = await tool("transcript", { sessionDir, page: true, limit: 2, ...(cursor && { cursor }) });
      pages.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    expect(pages[0].text).toBe("Streaming 你好");
    expect(pages.slice(-10)).toEqual(await transcript());

    // Fresh module instance, same durable receipts, no access to the previous live map.
    respond = body => body.messages.at(-1).content === "restart"
      ? sse(delta("ack") + done) : new Response(new ReadableStream({ start(controller) {
        controller.enqueue(encode(delta("working")));
      } }), { headers: { "content-type": "text/event-stream" } });
    await run("restart");
    await tool("inject", { operationId: "restart", message: "in flight" });
    await tool("inject", { operationId: "restart", message: "pending", images: input.images });
    await until(() => tool("transcript", { sessionDir, runId: "restart", limit: 1 }), items => items[0].text === "working");
    const oldTool = handlers.get("tool")!, oldDisconnect = disconnect;
    const beforeRestart = requests.length;
    try {
      const entry = packageRoot ? join(packageRoot, "index.ts") : "./index.ts";
      await import(`${entry}?restart`);
      expect(handlers.get("tool")).not.toBe(oldTool);
      const original = await tool("status", { operationId: "restart" });
      expect(original).toMatchObject({ outcome: null, failure: true, followUps: [
        { position: 1, state: "unknown" }, { position: 2, state: "not_sent" },
      ] });
      await run("restart");
      expect(await tool("status", { operationId: "restart" })).toEqual(original);
      expect((await tool("status", { operationId: "long" })).followUps).toEqual(stopped.followUps);
      expect(requests).toHaveLength(beforeRestart);
    } finally {
      if (disconnect !== oldDisconnect) disconnect();
      disconnect = oldDisconnect;
      handlers.set("tool", oldTool);
      await tool("abort", { operationId: "restart" });
      await status("restart");
    }
    expect((await transcript()).at(-1)).toMatchObject({ text: "working" });
    expect((await status("restart")).followUps).toMatchObject([{ state: "unknown" }, { state: "not_sent" }]);
    expect(requests).toHaveLength(beforeRestart);
    respond = body => body.messages.at(-1).content === "rejected"
      ? new Response(null, { status: 403 }) : Response.json({ choices: [{ message: { content: "received" }, finish_reason: "stop" }] });
    await tool("start", { ...input, operationId: "reject", images: [], providerOptions: { thinking: "adaptive" } });
    for (const message of ["accepted", "rejected", "pending"]) await tool("inject", { operationId: "reject", message });
    expect((await status("reject")).followUps).toMatchObject([
      { state: "finished" }, { state: "failed", error: expect.stringContaining("拒绝认证") }, { state: "not_sent" },
    ]);
    expect(requests.at(-1).reasoning_effort).toBe("adaptive");
    expect(requests.at(-1).messages.at(-1).content).toBe("rejected");
    respond = undefined;
    const revision = registration.configuration.revision;
    const updated = { model: "second", baseUrl: `${baseUrl}/`, nonStreaming: true };
    await publish(updated);
    expect(registration.configuration.revision).not.toBe(revision);
    expect(registration.capabilities.images).toBe(false);
    expect((await tool("inspect")).data.models).toEqual([{ id: "second", label: "second", effort: null }]);
    await tool("start", { ...input, operationId: "stale" });
    expect((await status("stale")).outcome.error).toContain("设置已变化");
    expect((await testConnection()).ok).toBe(true);
    expect(requests.at(-1).model).toBe("second");
    expect(requests.at(-1)).not.toHaveProperty("stream");
    expect(requests.at(-1)).not.toHaveProperty("stream_options");
    await tool("start", { ...input, configurationRevision: registration.configuration.revision, operationId: "no-images", images: [], providerOptions: {} });
    await expect(tool("inject", { operationId: "no-images", images: input.images })).rejects.toThrow("未启用图片");
    expect((await status("no-images")).followUps).toBeUndefined();
    const move = { model: "fixture", baseUrl: new URL("/v1", other.url).href };
    expect(await validate(move)).toMatchObject({ ok: false, message: expect.stringContaining("清除旧 API Key") });
    await expect(tool("settings", { action: "write", values: move })).rejects.toThrow("操作无效");
    // A source edit can change the address without going through the Web form.
    await publish(move);
    expect((await tool("health")).available).toBe(false);
    expect(await testConnection()).toMatchObject({ ok: false, message: expect.stringContaining("API Key") });
    await tool("start", { ...input, operationId: "unbound", configurationRevision: registration.configuration.revision, images: [], providerOptions: {} });
    expect((await status("unbound")).outcome.error).toContain("API Key");
    expect(otherRequests).toBe(0);
    await publish(updated);
    delete credentials[view.sections[0].fields[0].secretField];
    const moved = await validate(move);
    expect(moved.ok).toBe(true);
    expect(moved.credentialField).not.toBe(first.credentialField);
    await publish(move);
    credentials[moved.credentialField] = "new-fixture-key";
    expect((await testConnection()).ok).toBe(true);
    expect(otherRequests).toBe(1);
    await publish(updated);
    expect((await tool("health")).available).toBe(false);
  } finally {
    finishFirst.resolve();
    finishBlocked.resolve();
    server.stop(true);
    other.stop(true);
    disconnect?.();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(data, { recursive: true, force: true });
    mock.restore();
  }
});
