import { defineConfig } from "vitest/config";

// Each test starts real Pi processes.
export default defineConfig({
  test: { testTimeout: 40_000, hookTimeout: 40_000 },
});
