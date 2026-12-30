import { quickpickle } from "quickpickle";
import { defineConfig } from "vitest/config";

/**
 * Two projects: `unit` runs the tests in `test/`, `features` runs the Gherkin scenarios in `features/` with QuickPickle.
 * FEATURES_SKIP_TAGS (comma-separated, e.g. `@approved,@proposed`) adds tags to skip; the `test` and `test:features`
 * scripts set it, so a run without it, such as one scenario by ID, also runs the skipped tags.
 * FEATURES_PART (e.g. `2/3`) runs one of several equal parts of the scenarios: `test/steps/part.ts`.
 * A step may take STEP_TIMEOUT: the first step that needs a server, such as the Docker sshd, waits for its start. A
 * whole scenario may take SCENARIO_TIMEOUT: undoing an upload waits for real programs, in more than one step.
 * In CI (`CI=true`) the Docker image must be there; elsewhere the tests that need it are skipped without it.
 */
const skipTags = ["@skip", ...(process.env["FEATURES_SKIP_TAGS"]?.split(",").filter((tag) => tag !== "") ?? [])];

const [, part, of] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(process.env["FEATURES_PART"] ?? "1/1") ?? [];
const featuresPart = { part: Number(part), of: Number(of) };
if (!(featuresPart.part <= featuresPart.of)) throw new Error("FEATURES_PART is not `<part>/<parts>`, such as `2/3`.");

const STEP_TIMEOUT = 60_000;
const SCENARIO_TIMEOUT = 120_000;

export default defineConfig({
  test: {
    testTimeout: 20_000,
    provide: { dockerImageRequired: process.env["CI"] === "true", featuresPart },
    projects: [
      { extends: true, test: { name: "unit", include: ["test/**/*.test.ts"] } },
      {
        extends: true,
        plugins: [quickpickle({ skipTags, stepTimeout: STEP_TIMEOUT })],
        // QuickPickle writes the skip into the transformed file, and Vitest's module cache does not see
        // FEATURES_SKIP_TAGS, so a cached file would keep the skip of an earlier run.
        test: {
          name: "features",
          include: ["features/**/*.feature"],
          setupFiles: ["test/steps/part.ts", "test/steps/index.ts"],
          testTimeout: SCENARIO_TIMEOUT,
          fsModuleCache: false,
        },
      },
    ],
  },
});
