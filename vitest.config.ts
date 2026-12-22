import { quickpickle } from "quickpickle";
import { defineConfig } from "vitest/config";

/**
 * Two projects: `unit` runs the tests in `test/`, `features` runs the Gherkin scenarios in `features/` with QuickPickle.
 * FEATURES_SKIP_TAGS (comma-separated, e.g. `@approved,@proposed`) adds tags to skip; the `test` and `test:features`
 * scripts set it, so a run without it, such as one scenario by ID, also runs the skipped tags.
 */
const skipTags = ["@skip", ...(process.env["FEATURES_SKIP_TAGS"]?.split(",").filter((tag) => tag !== "") ?? [])];

export default defineConfig({
  test: {
    testTimeout: 20_000,
    projects: [
      { extends: true, test: { name: "unit", include: ["test/**/*.test.ts"] } },
      {
        extends: true,
        plugins: [quickpickle({ skipTags })],
        // QuickPickle writes the skip into the transformed file, and Vitest's module cache does not see
        // FEATURES_SKIP_TAGS, so a cached file would keep the skip of an earlier run.
        test: {
          name: "features",
          include: ["features/**/*.feature"],
          setupFiles: ["test/steps/index.ts"],
          fsModuleCache: false,
        },
      },
    ],
  },
});
