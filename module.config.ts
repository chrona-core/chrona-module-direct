import { defineModule } from "chrona";
import { z } from "zod";
import { settingsConfig } from "./preferences.ts";

export default defineModule({
  name: "direct",
  version: "0.1.0",
  description: "Chat with an OpenAI-compatible model API without a local agent executable.",

  provides: { provider: "1.0.0" },

  dependencies: { "kernel.agent": { version: "^1.0.0" } },

  runtime: { keepAlive: true, register: true },

  permissions: { effects: ["network"], uses: ["agent.register", "secrets.get", "runtime-callback.event"] },

  data: { schema: 1, storage: { receipts: { kind: "sqlite" } } },

  settings: {
    model: {
      title: settingsConfig.model.description,
      schema: z.string().default(settingsConfig.model.default),
      apply: "reload",
    },
    baseUrl: {
      title: settingsConfig.baseUrl.description,
      schema: z.string().default(settingsConfig.baseUrl.default),
      apply: "reload",
    },
    images: {
      title: settingsConfig.images.description,
      schema: z.boolean().default(settingsConfig.images.default),
      apply: "reload",
    },
    reasoning: {
      title: settingsConfig.reasoning.description,
      schema: z.boolean().default(settingsConfig.reasoning.default),
      apply: "reload",
    },
    nonStreaming: {
      title: settingsConfig.nonStreaming.description,
      schema: z.boolean().default(settingsConfig.nonStreaming.default),
      apply: "reload",
    },
  },

  secrets: { direct_model_api: {} },

  tools: {
    settings: {
      agent: "never",
      description: "Inspect, validate or test the model connection",
      input: z.strictObject({ action: z.enum(["read", "validate", "test-connection"]), input: z.looseObject({}).optional() }),
      output: z.unknown(),
    },
    health: {
      contract: "provider",
      description: "Check model settings and credentials",
      visibility: ["kernel"],
      readOnly: true,
      output: z.unknown(),
    },
    inspect: {
      contract: "provider",
      description: "List the configured model",
      visibility: ["kernel"],
      readOnly: true,
      output: z.unknown(),
    },
    start: {
      contract: "provider",
      description: "Start a model conversation turn",
      visibility: ["kernel"],
      input: z.strictObject({
        operationId: z.string(),
        runId: z.string().optional(),
        token: z.string().optional(),
        lane: z.string().optional(),
        cwd: z.string().optional(),
        sessionDir: z.string(),
        prompt: z.string(),
        systemPrompt: z.string(),
        resources: z.string().optional(),
        model: z.string().optional(),
        configurationRevision: z.string().optional(),
        callbacks: z.string(),
        sessionId: z.string().nullable().optional(),
        deadline: z.string().nullable(),
        providerOptions: z.looseObject({}).optional(),
        images: z.array(z.looseObject({})).optional(),
        extraTools: z.array(z.string()).optional(),
        searchTools: z.boolean().optional(),
        tools: z.array(z.looseObject({})).optional(),
        hostPaths: z.array(z.string()).optional(),
        content: z.array(z.looseObject({})).optional(),
      }),
      output: z.unknown(),
    },
    status: {
      contract: "provider",
      description: "Read the conversation turn outcome",
      visibility: ["kernel"],
      readOnly: true,
      output: z.unknown(),
    },
    inject: {
      contract: "provider",
      description: "Queue a follow-up message or enabled images after the current reply",
      visibility: ["kernel"],
      input: z.strictObject({
        operationId: z.string(),
        message: z.string().optional(),
        images: z.array(z.strictObject({ mime: z.string(), base64: z.string() })).optional(),
      }),
      output: z.unknown(),
    },
    abort: {
      contract: "provider",
      description: "Stop an in-flight model request",
      visibility: ["kernel"],
      output: z.unknown(),
    },
    release: {
      contract: "provider",
      description: "Acknowledge a settled model request",
      visibility: ["kernel"],
      output: z.unknown(),
    },
    transcript: {
      contract: "provider",
      description: "Read recent assistant replies",
      visibility: ["kernel"],
      readOnly: true,
      input: z.strictObject({ sessionDir: z.string(), limit: z.number(), runId: z.string().optional(), page: z.boolean().optional(), cursor: z.string().optional() }),
      output: z.unknown(),
    },
  },

  metadata: {
    schema: 1,
    title: "Direct",
    titleZh: "直连模型",
    description: "直连兼容 OpenAI 的模型 API。",
    descriptionEn: "Connect directly to an OpenAI-compatible model API.",
    category: "Providers",
    categoryZh: "执行提供方",
    icon: "zap"
  },
});
