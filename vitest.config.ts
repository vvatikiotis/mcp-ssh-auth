import { quickpickle } from "quickpickle";
import { defineConfig } from "vitest/config";

/**
 * The project `unit` runs the tests in `test/`; `features` runs the Gherkin scenarios in `features/` with QuickPickle.
 * FEATURES_SKIP_TAGS (comma-separated, e.g. `@approved,@proposed`) adds tags to skip; the `test` and `test:features`
 * scripts set it, so a run without it, such as one scenario by ID, also runs the skipped tags.
 * FEATURES_PART (e.g. `2/3`) runs one of several equal parts of the scenarios: `test/steps/part.ts`.
 * FEATURES_SPLIT (e.g. `4`) runs those scenarios in that many projects at the same time, `features-1` to `features-4`:
 * the scenarios of one file run one after another, and `transfer.feature` takes longer than all other files together.
 * The scripts set it too, so a run of one scenario by ID has the one project `features`.
 * A step may take STEP_TIMEOUT: the first step that needs a server, such as the Docker sshd, waits for its start. A
 * whole scenario may take SCENARIO_TIMEOUT: undoing an upload waits for real programs, in more than one step.
 * In CI (`CI=true`) the Docker image must be there; elsewhere the tests that need it are skipped without it.
 */
const skipTags = ["@skip", ...(process.env["FEATURES_SKIP_TAGS"]?.split(",").filter((tag) => tag !== "") ?? [])];

const [, part, of] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(process.env["FEATURES_PART"] ?? "1/1") ?? [];
const jobPart = { part: Number(part), of: Number(of) };
if (!(jobPart.part <= jobPart.of)) throw new Error("FEATURES_PART is not `<part>/<parts>`, such as `2/3`.");

const split = Number(process.env["FEATURES_SPLIT"] ?? "1");
if (!Number.isInteger(split) || split < 1) throw new Error("FEATURES_SPLIT is not a number of projects, such as `4`.");
const featuresProjects = Array.from({ length: split }, (_, n) => ({
  name: split === 1 ? "features" : `features-${n + 1}`,
  featuresPart: { part: jobPart.part + n * jobPart.of, of: jobPart.of * split },
}));

const STEP_TIMEOUT = 60_000;
const SCENARIO_TIMEOUT = 120_000;

export default defineConfig({
  test: {
    testTimeout: 20_000,
    provide: { dockerImageRequired: process.env["CI"] === "true" },
    projects: [
      { extends: true, test: { name: "unit", include: ["test/**/*.test.ts"] } },
      ...featuresProjects.map(({ name, featuresPart }) => ({
        extends: true as const,
        plugins: [quickpickle({ skipTags, stepTimeout: STEP_TIMEOUT })],
        // QuickPickle writes the skip into the transformed file, and Vitest's module cache does not see
        // FEATURES_SKIP_TAGS, so a cached file would keep the skip of an earlier run.
        test: {
          name,
          include: ["features/**/*.feature"],
          setupFiles: ["test/steps/part.ts", "test/steps/index.ts"],
          testTimeout: SCENARIO_TIMEOUT,
          fsModuleCache: false,
          provide: { featuresPart },
        },
      })),
    ],
  },
});
