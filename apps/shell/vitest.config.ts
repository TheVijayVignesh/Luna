// vitest config. Pure-Node by default so the conversation
// FSM and adapters can be exercised without spinning up a
// browser. Files under src/conversation/**/*.test.ts are
// picked up automatically.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    globals: false,
    reporters: ["default"],
  },
});
