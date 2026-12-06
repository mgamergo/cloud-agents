import { expect, it } from "vitest";
import { derivePullRequestTitle } from "./pr-title.ts";

it("uses a clean first line of the task prompt", () => {
  expect(derivePullRequestTitle("  Fix addition edge cases.  \n\nMore detail")).toBe("Fix addition edge cases");
  expect(derivePullRequestTitle("\n\t")).toBe("Apply agent changes");
  expect(derivePullRequestTitle(`${"word ".repeat(30)}end`).length).toBeLessThanOrEqual(98);
});
