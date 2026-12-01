import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Tabs } from "./Tabs";

it("keeps transcript content rendered in the inactive panel when diff is selected", () => {
  const markup = renderToStaticMarkup(
    <Tabs<"transcript" | "diff">
      tabs={[
        { label: "Transcript", value: "transcript" },
        { label: "Diff", value: "diff" },
      ]}
      value="diff"
      onChange={() => {}}
      label="Run output"
      keepMounted="transcript"
    >
      {(tab) => (tab === "transcript" ? <p>Transcript content</p> : <p>Diff content</p>)}
    </Tabs>,
  );
  expect(markup).toMatch(
    /class="tab-panel-retained"[^>]* inert="" hidden=""[^>]*><p>Transcript content<\/p>/,
  );
  expect(markup).toContain("<p>Diff content</p>");
});
