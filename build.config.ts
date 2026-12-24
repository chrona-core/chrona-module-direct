export const buildConfig = {
  steps: [{ type: "bun", entry: "index.ts", target: "linux-x64", toolchain: "1.4.5",
    inputs: ["package.json", "bun.lock", "index.ts", "model.ts", "settings.config.ts"], outputs: ["index.ts"] }],
};
