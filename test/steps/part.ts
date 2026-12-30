/**
 * Several CI jobs, and several Vitest projects in each run, share the scenarios. With `{ part: 2, of: 3 }`, which
 * `vitest.config.ts` provides, the second of each three scenarios of a file runs. With `{ part: 1, of: 1 }`, all run.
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
