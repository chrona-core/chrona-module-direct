export const settingsConfig = {
  model: { type: "string", scope: "module", default: "", apply: "reload", description: "Model ID (up to 500 characters). Leave empty until a model is selected." },
  baseUrl: { type: "string", scope: "module", default: "https://api.openai.com/v1", apply: "reload", description: "OpenAI-compatible HTTPS base URL or loopback HTTP URL. Leave empty for the default. Clear the old API key before changing services." },
  images: { type: "boolean", scope: "module", default: false, apply: "reload", description: "Enable for models that accept images." },
  reasoning: { type: "boolean", scope: "module", default: false, apply: "reload", description: "Enable for models that accept reasoning_effort." },
  nonStreaming: { type: "boolean", scope: "module", default: false, apply: "reload", description: "Enable for APIs that reject streaming options." },
} as const;
