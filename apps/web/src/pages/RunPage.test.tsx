import type { RunView, TaskDetailView } from "@ca/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router";
import { expect, it } from "vitest";
import { RunDetails, safeTraceUrl } from "../run/RunDetails";
import { RunPage } from "./RunPage";

it("renders run status in a polite live region", () => {
  const client = new QueryClient();
  const run: RunView = {
    id: "b32a32c9-53fc-43d7-b742-33f98bb91c33",
    taskId: "7c697ef8-02cd-48ab-b46d-77203c640559",
    attempt: 1,
    status: "SUCCEEDED",
    errorCode: null,
    errorMessage: null,
    baseSha: null,
    resultBranch: null,
    prUrl: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    model: null,
    lastEventSeq: 0,
    createdAt: "2026-11-28T08:00:00.000Z",
    startedAt: "2026-11-28T08:00:00.000Z",
    finishedAt: "2026-11-28T08:01:00.000Z",
  };
  const task: TaskDetailView = {
    id: run.taskId,
    repo: "owner/repo",
    baseBranch: "main",
    prompt: "Update the tests",
    createdAt: run.createdAt,
    runs: [run],
  };
  client.setQueryData(["run", run.id], run);
  client.setQueryData(["task", task.id], task);

  try {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/runs/${run.id}`]}>
          <Routes>
            <Route path="/runs/:runId" element={<RunPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).toMatch(/<span role="status"[^>]*>(?:(?!<\/dd>).)*Succeeded/);
  } finally {
    client.clear();
  }
});

const traceId = "0123456789abcdef0123456789abcdef";

function telemetryRun(): RunView {
  return {
    id: "b32a32c9-53fc-43d7-b742-33f98bb91c33",
    taskId: "7c697ef8-02cd-48ab-b46d-77203c640559",
    attempt: 2,
    status: "SUCCEEDED",
    errorCode: null,
    errorMessage: null,
    baseSha: "1234567890abcdef",
    resultBranch: null,
    prUrl: null,
    tokenBudget: 10_000,
    inputTokens: 10,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.01,
    model: "qwen/qwen4-35b-a3b",
    lastEventSeq: 20,
    createdAt: "2026-11-28T08:00:00.000Z",
    startedAt: "2026-11-28T08:00:30.000Z",
    finalizingStartedAt: "2026-11-28T08:03:30.000Z",
    finishedAt: "2026-11-28T08:04:00.000Z",
    traceId,
  };
}

it("renders live cache, budget, and trace telemetry", () => {
  const html = renderToStaticMarkup(
    <RunDetails
      run={telemetryRun()}
      usage={{ inputTokens: 1_200, outputTokens: 800, cacheReadTokens: 600, cacheWriteTokens: 400 }}
      cost={12.345}
      modelLabel="Qwen4 35B"
      traceUrl={safeTraceUrl("https://grafana.example.com/traces/{traceId}", traceId)}
    />,
  );

  const text = html.replace(/<[^>]+>/g, "");
  expect(text).toContain("Cost$12.35");
  expect(text).toContain("Input tokens1.2k");
  expect(text).toContain("Output tokens800");
  expect(text).toContain("Cache read tokens600");
  expect(text).toContain("Cache write tokens400");
  expect(text).toContain("Cache hit rate27%");
  expect(text).toContain("Token budget2k of 10k");
  expect(html).toContain('style="width:20%"');
  expect(html).toContain("<code>0123456789ab</code>");
  expect(html).toContain(`href="https://grafana.example.com/traces/${traceId}"`);
  expect(html).toContain("Open trace");
});

it("renders a trace id without a link unless the template is a safe http URL", () => {
  expect(safeTraceUrl("javascript:alert({traceId})", traceId)).toBeNull();
  expect(safeTraceUrl("ftp://traces.example.com/{traceId}", traceId)).toBeNull();
  expect(safeTraceUrl("https://traces.example.com/no-placeholder", traceId)).toBeNull();

  const html = renderToStaticMarkup(
    <RunDetails
      run={telemetryRun()}
      usage={telemetryRun()}
      cost={0}
      modelLabel="Qwen4 35B"
      traceUrl={null}
    />,
  );
  expect(html).toContain("<code>0123456789ab</code>");
  expect(html).not.toContain("Open trace");
});
