export const settingsConfig = {
  model: { type: "string", default: "", description: "Model ID (up to 500 characters). Leave empty until a model is selected." },
  baseUrl: { type: "string", default: "https://api.openai.com/v1", description: "OpenAI-compatible HTTPS base URL or loopback HTTP URL. Leave empty for the default. Clear the old API key before changing services." },
  images: { type: "boolean", default: false, description: "Enable for models that accept images." },
  reasoning: { type: "boolean", default: false, description: "Enable for models that accept reasoning_effort." },
  nonStreaming: { type: "boolean", default: false, description: "Enable for APIs that reject streaming options." },
} as const;
