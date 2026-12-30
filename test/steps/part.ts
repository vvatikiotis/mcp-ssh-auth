/**
 * In CI, each of several jobs runs a part of the scenarios: with FEATURES_PART at `2/3`, `vitest.config.ts` provides
 * `{ part: 2, of: 3 }`, and the second of each three scenarios of a file runs. Without it, every scenario runs.
 */
import { beforeEach, inject } from "vitest";

declare module "vitest" {
  interface ProvidedContext {
    /** Set in `vitest.config.ts`. */
    readonly featuresPart: { readonly part: number; readonly of: number };
  }
}

const { part, of } = inject("featuresPart");
let scenarios = 0;

beforeEach(({ skip }) => {
  scenarios += 1;
  skip(scenarios % of !== part % of, `not in part ${part} of ${of}`);
});
