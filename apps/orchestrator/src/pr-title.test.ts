import { expect, it } from "vitest";
import { derivePullRequestTitle } from "./pr-title.ts";

it("uses a clean first line of the task prompt", () => {
  expect(derivePullRequestTitle("  Fix addition edge cases.  \n\nMore detail")).toBe(
    "Fix addition edge cases",
  );
  expect(derivePullRequestTitle("\n\t")).toBe("Changes from Cloud Agents");
  expect(derivePullRequestTitle(`${"word ".repeat(30)}end`).length).toBeLessThanOrEqual(98);
});

it("ignores a punctuation-only first line when deriving a title", () => {
  expect(derivePullRequestTitle("...\nFix the checkout race")).toBe("Fix the checkout race");
  expect(derivePullRequestTitle("---\nFix markdown divider handling")).toBe("Fix markdown divider handling");
});
