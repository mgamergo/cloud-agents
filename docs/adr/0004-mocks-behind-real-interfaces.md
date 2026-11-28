# 0004. External services are mocked behind their real wire protocols

Status: accepted

## Context

Two dependencies need paid or personal accounts: the Claude API (an API key, billed per token) and GitHub
(a GitHub App installed on a repository). Tests, CI and demos must run without either, and must still
exercise the code that talks to them.

## Decision

Mock at the wire, not at the interface:

- **`packages/mock-model`** answers `POST /v1/messages` with server-sent events in the exact streaming
  format of the Messages API (`message_start`, `content_block_delta` with `text_delta` and
  `input_json_delta`, `message_delta` with the stop reason and usage, `message_stop`). It picks each turn
  from a script that reads the conversation, so it really fixes the bug in `fixtures/sample-repo`. The real
  `@anthropic-ai/sdk` stream parser consumes it; a test asserts exactly that.
- **`apps/github-mock`** (phase 6) serves git smart-HTTP through `git http-backend` and the few REST
  endpoints the finalizer calls, so `git clone`, `git push` and Octokit run unmodified.

The credential proxy chooses between the real upstream and the mock with one setting (`MODEL_MODE`).

## Alternatives considered

- **Interface-level fakes** (a `FakeModelClient` class). Simpler, but the SDK's parser, our proxy's
  metering of SSE usage events, and the git protocol would never run in tests.
- **Record/replay of real responses.** Deterministic and realistic, but needs an API key once and goes stale
  when the prompt changes. A good later addition for regression tests against a real model.

## Consequences

- The whole pipeline (create → sandbox → events → diff → PR) runs in CI for free.
- The mock's script must be kept in step with the fixture repository. Scenario markers in the prompt
  (`[mock:slow]`, `[mock:refuse]`, `[mock:noop]`, `[mock:workflow]`) drive the failure-path tests.
