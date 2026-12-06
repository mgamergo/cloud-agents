import type { RunView } from "@ca/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router";
import { expect, it } from "vitest";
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
  client.setQueryData(["run", run.id], run);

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
    expect(html).toMatch(/role="status"><span [^>]*><span [^>]*aria-hidden="true"[^>]*><\/span>Succeeded/);
  } finally {
    client.clear();
  }
});
