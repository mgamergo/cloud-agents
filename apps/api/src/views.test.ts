import { RunView } from "@ca/contracts";
import type { RunRow } from "@ca/db";
import { expect, it } from "vitest";
import { toRunView } from "./views.ts";

const traceId = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const row: RunRow = {
  id: "018f6f7f-8f6f-7f6f-8f6f-8f6f8f6f8f6f",
  taskId: "018f6f7f-0000-7000-8000-000000000001",
  attempt: 2,
  status: "FINALIZING",
  model: "claude-opus-5-5",
  availableAt: new Date("2026-01-01T00:00:00Z"),
  workerId: null,
  leaseExpiresAt: null,
  sandboxId: null,
  baseSha: null,
  deadlineAt: null,
  maxTurns: 150,
  tokenBudget: 123_456,
  traceParent: `00-${traceId}-0123456789abcdef-01`,
  lastEventSeq: 0,
  lastEventAt: null,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  summary: null,
  changedFiles: null,
  diffObjectKey: null,
  transcriptObjectKey: null,
  resultBranch: null,
  prUrl: null,
  errorCode: null,
  errorMessage: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  startedAt: new Date("2026-01-01T00:01:00Z"),
  finalizingStartedAt: new Date("2026-01-01T00:02:00Z"),
  finishedAt: null,
  updatedAt: new Date("2026-01-01T00:02:00Z"),
};

it("includes budget, finalizing timestamp and parsed trace id in run views", () => {
  const view = RunView.parse(toRunView(row));
  expect(view).toMatchObject({
    tokenBudget: 123_456,
    finalizingStartedAt: "2026-01-01T00:02:00.000Z",
    traceId,
  });
});

it("returns null telemetry fields when the run has no trace or finalizing timestamp", () => {
  const view = toRunView({ ...row, traceParent: null, finalizingStartedAt: null });
  expect(view.traceId).toBeNull();
  expect(view.finalizingStartedAt).toBeNull();
  expect(toRunView({ ...row, traceParent: "invalid" }).traceId).toBeNull();
});
