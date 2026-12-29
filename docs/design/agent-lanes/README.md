# Agent lanes: control plane redesign

> Superseded by [ADR 0011](../../adr/0011-one-active-run-per-task.md). These mockups show several models running at
> once, which the app no longer does. They are kept as a record.

Static mockups for the parallel-agents control plane. Open the `.html` files in a browser, or see the
`.png` captures at 1440px wide. They are references for layout, tokens, and copy, not code to copy.

| Screen | File | Job |
| --- | --- | --- |
| Home | `home.html` | Describe a change, pick a repo, branch, and up to 4 models, start them. Live lanes for running tasks, recent tasks below. |
| Model picker | `picker.html` | Multi-select popover over the composer, with each model's color, blurb, and price. |
| Task | `task.html` | One task fanned out to several models: lanes on a shared time axis, then a comparison of results. |
| Run | `run.html` | One agent's transcript with compact tool rows on the left, changes and the draft PR on the right. |

## Ideas that carry the design

- **Model color is identity.** Every model has one hue, used for its dot, lane, chips, and result card
  edge. The glow behind the composer is a blend of the selected models' hues, so it changes with the
  selection and says which agents will run.
- **Lanes on a shared clock.** Each agent in a task gets a lane with ticks placed by time: read, shell,
  edit, tests pass, tests fail. A finished lane ends in a flag (`PR #4` or `Failed`); a running lane
  ends in a pulsing dot. Lanes in one task share the axis, so the race is readable at a glance.

## Tokens

| Token | Value | Use |
| --- | --- | --- |
| paper | `#F6F7F9` | page background |
| surface | `#FFFFFF` | panels, composer |
| ink | `#1A1F2B` | text |
| muted | `#667085` | secondary text |
| line | `#E3E6EC` | borders, `#EEF0F4` for inner dividers |
| action | `#4B3BFF` | primary buttons, links |
| ok / bad | `#12B886` / `#E5484D` | tests pass, PR ready / failure |
| model hues | Qwen `#7C5CFF`, DeepSeek `#2F7BFF`, Gemma `#F2A516`, GLM `#12B886`, Mistral `#FF6B3D`, gpt-oss `#475467`, Claude `#D97757` | model identity |

Type: Bricolage Grotesque for headings (650, tight tracking), Geist for the interface, Geist Mono only
for code, commands, paths, and diffs. Sentence case everywhere, no all-caps labels.

## Known gaps in the mockups

- The picker popover must layer above the suggestion chips (render it in a portal or top layer).
- The run page in the mockup shows a follow-up box. The backend has no follow-up runs, so the build
  replaces it with "Retry" and "Try another model".
- Dark mode is not mocked. Derive it from the same roles, keeping model hues unchanged.
