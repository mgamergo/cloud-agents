import type { CatalogModel, RunEvent, RunView } from "@ca/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Lanes } from "./Lanes";

const model: CatalogModel = {
  id: "qwen/qwen4-35b-a3b",
  label: "Qwen4 35B",
  blurb: "Fast",
  hue: "#7C5CFF",
  inputPerMTok: 0.06,
  outputPerMTok: 0.36,
  cacheReadPerMTok: 0,
  cacheWritePerMTok: 0,
  isDefault: false,
};

function run(status: RunView["status"], id: string, finishedAt: string | null): RunView {
  return {
    id,
    taskId: "7c697ef8-02cd-48ab-b46d-77203c640559",
    attempt: 1,
    status,
    errorCode: null,
    errorMessage: null,
    baseSha: null,
    resultBranch: null,
    prUrl: finishedAt ? "https://github.com/acme/repo/pull/7" : null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.01,
    model: model.id,
    lastEventSeq: 0,
    createdAt: "2026-11-28T08:00:00.000Z",
    startedAt: "2026-11-28T08:00:00.000Z",
    finishedAt,
  };
}

function usageEvent(runId: string, seq: number, inputTokens: number, outputTokens: number): RunEvent {
  return {
    runId,
    seq,
    ts: "2026-11-28T08:00:10.000Z",
    type: "usage",
    ephemeral: false,
    payload: { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

it("renders running and finished lanes differently", () => {
  const html = renderToStaticMarkup(
    <Lanes
      runs={[
        run("RUNNING", "b32a32c9-53fc-43d7-b742-33f98bb91c33", null),
        {
          ...run("SUCCEEDED", "c32a32c9-53fc-43d7-b742-33f98bb91c33", "2026-11-28T08:01:00.000Z"),
          startedAt: "2026-11-28T08:00:30.000Z",
        },
      ]}
      models={[model]}
      now={Date.parse("2026-11-28T08:02:00.000Z")}
    />,
  );
  expect(html).toContain("Working");
  expect(html).toContain("PR #7");
  expect(html).toContain("Tests pass");
  expect(html).toContain("Tests fail");
  expect(html).toMatch(/class="done" style="left:0%;width:/);
  expect(html).toContain('class="done" style="left:25%;width:25%');
});

it("does not count queue time as execution for a run cancelled before start", () => {
  const cancelled = {
    ...run("CANCELLED", "d32a32c9-53fc-43d7-b742-33f98bb91c33", "2026-11-28T08:01:00.000Z"),
    startedAt: null,
    prUrl: null,
  };
  const html = renderToStaticMarkup(
    <Lanes runs={[cancelled]} models={[model]} now={Date.parse("2026-11-28T08:02:00.000Z")} />,
  );
  expect(html).toContain("Cancelled");
  expect(html).toContain("<b>0 s</b>");
});

it("updates lane cost live from usage events without regressing below the snapshot", () => {
  const active = run("RUNNING", "e32a32c9-53fc-43d7-b742-33f98bb91c33", null);
  const eventsByRun = {
    [active.id]: [usageEvent(active.id, 1, 500_000, 500_000), usageEvent(active.id, 2, 500_000, 500_000)],
  };
  const html = renderToStaticMarkup(
    <Lanes
      runs={[active]}
      models={[model]}
      eventsByRun={eventsByRun}
      defaultModel={model.id}
      now={Date.parse("2026-11-28T08:02:00.000Z")}
    />,
  );
  expect(html).toContain("<b>$0.42</b> spent");

  const snapshotAhead = renderToStaticMarkup(
    <Lanes
      runs={[{ ...active, costUsd: 0.5 }]}
      models={[model]}
      eventsByRun={eventsByRun}
      defaultModel={model.id}
      now={Date.parse("2026-11-28T08:02:00.000Z")}
    />,
  );
  expect(snapshotAhead).toContain("<b>$0.50</b> spent");
});
