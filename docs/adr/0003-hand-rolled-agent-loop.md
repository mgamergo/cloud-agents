# 0003. A hand-rolled agent loop with Anthropic-defined tools

Status: accepted

## Context

The sandbox must run a tool-using model loop: send the conversation, run the tools the model asks for,
send back the results, repeat until it is done. Options range from writing the loop ourselves to letting a
hosted product run both the loop and the sandbox.

## Decision

- **A manual loop over the Messages API** (`sandbox/adapter/src/agent.ts`), streaming each turn with
  `client.beta.messages.stream()` + `finalMessage()`.
- **Anthropic-defined client tools**: `bash_20250124` and `text_editor_20250728`
  (`str_replace_based_edit_tool`). The model is trained on them and they take no schema from us; we only
  implement the handlers.
- Model `claude-opus-5-5`, adaptive thinking, `effort: high`, automatic prompt caching
  (`cache_control: {type: "ephemeral"}`), and server-side refusal fallbacks (`fallbacks: "default"`).
- The model call is an injected function (`ModelCall`), so tests drive the loop with scripted replies.

Rules the loop follows, each covered by a test:

1. Check `stop_reason` before running any tool (a `max_tokens` or `refusal` turn can carry a truncated
   tool input).
2. Append the assistant's whole `content` array (thinking blocks included), never just its text.
3. Return every `tool_result` for one assistant turn in a single user message.
4. A failing tool is a `tool_result` with `is_error: true`, never a dropped result.
5. Keep tools and the system prompt byte-identical for the whole run, so the cached prefix hits.

## Alternatives considered

- **The SDK's Tool Runner** (`client.beta.messages.toolRunner`). Less code. Rejected because the platform
  needs control at exactly the points the runner hides: emitting an event per delta/tool call/result,
  backpressure before each request, cancellation between tool calls, and mapping each stop reason and
  SDK error onto a run error code.
- **Claude Managed Agents.** Anthropic hosts the loop and a per-session sandbox. This is the right choice
  for a product that does not need its own sandbox fleet. The whole point of this project is to build and
  explain that fleet (isolation, zero secrets, leases, event pipeline), so it would remove the parts worth
  learning.
- **Custom tools with our own JSON schemas** (`read_file`, `run_command`, …). More control over the
  interface, but the model is not trained on them, and each one is a schema to maintain.

## Consequences

- About 200 lines we own and must keep correct. They are the most-tested lines in the adapter.
- Moving to the Tool Runner or Managed Agents later is possible without touching the rest of the platform:
  the gateway protocol and the event envelope do not depend on how the loop is written.
