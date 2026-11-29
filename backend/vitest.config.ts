import { defineConfig } from "vitest/config";

// Integration suites each boot an in-process Postgres (PGlite) that needs several hundred MB.
// Unbounded parallelism exhausts memory on smaller machines, so cap it; CI can raise it.
export default defineConfig({
  test: {
    maxWorkers: Number(process.env.VITEST_MAX_WORKERS) || 2,
  },
});
