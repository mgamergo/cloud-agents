import type { RunStatus } from "@ca/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, ChevronDown, X } from "lucide-react";
import type { ReactNode } from "react";
import { useId, useRef, useState } from "react";
import { z } from "zod";
import type { Item } from "../stream/reducer";
import { Button } from "../ui/Button";

const bashInput = z.object({ command: z.string() });
const editorInput = z.object({
  command: z.enum(["view", "create", "str_replace", "insert"]),
  path: z.string(),
});
const editorLabels = { view: "View", create: "Create", str_replace: "Edit", insert: "Insert" };

function CodeSpans({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    parts.push(text.slice(offset, match.index), <code key={match.index}>{match[1]}</code>);
    offset = match.index + match[0].length;
  }
  parts.push(text.slice(offset));
  return parts;
}

function Prose({ text, draft }: { text: string; draft?: boolean }) {
  let offset = 0;
  const paragraphs = text.split("\n\n").map((paragraph) => {
    const start = offset;
    offset += paragraph.length + 2;
    return { text: paragraph, start };
  });
  return (
    <div className="prose-text">
      {paragraphs.map((paragraph, index) => (
        <p key={paragraph.start}>
          <CodeSpans text={paragraph.text} />
          {draft && index === paragraphs.length - 1 && <span className="draft-caret" aria-hidden="true" />}
        </p>
      ))}
    </div>
  );
}

function ToolLabel({ item }: { item: Extract<Item, { kind: "tool" }> }) {
  if (item.name === "bash") {
    const input = bashInput.safeParse(item.input);
    if (input.success) return <code>$ {input.data.command}</code>;
  }
  if (item.name === "str_replace_based_edit_tool") {
    const input = editorInput.safeParse(item.input);
    if (input.success)
      return (
        <span>
          {editorLabels[input.data.command]} <code>{input.data.path}</code>
        </span>
      );
  }
  return <span>{item.name}</span>;
}

function ToolRow({
  item,
  expanded,
  onToggle,
}: {
  item: Extract<Item, { kind: "tool" }>;
  expanded: boolean;
  onToggle: () => void;
}) {
  const id = useId();
  const { result } = item;
  return (
    <div className="tool-row">
      {result ? (
        <>
          <button
            type="button"
            className="tool-toggle"
            aria-expanded={expanded}
            aria-controls={id}
            onClick={onToggle}
          >
            <ChevronDown size={16} aria-hidden="true" />
            <span className="tool-label">
              <ToolLabel item={item} />
            </span>
            {result.isError ? (
              <X role="img" aria-label="Failed" size={16} />
            ) : (
              <Check role="img" aria-label="Succeeded" size={16} />
            )}
          </button>
          <div id={id} hidden={!expanded} className="tool-result">
            <pre tabIndex={expanded ? 0 : -1}>{result.output}</pre>
            {result.truncated && <p className="text-sm text-muted">Output truncated</p>}
          </div>
        </>
      ) : (
        <p className="tool-pending">
          <span className="tool-label">
            <ToolLabel item={item} />
          </span>
        </p>
      )}
    </div>
  );
}

function TranscriptItem({
  item,
  previous,
  expanded,
  onToggle,
}: {
  item: Item;
  previous: Item | undefined;
  expanded: boolean;
  onToggle: () => void;
}) {
  switch (item.kind) {
    case "message":
      return <Prose text={item.text} />;
    case "tool":
      return <ToolRow item={item} expanded={expanded} onToggle={onToggle} />;
    case "log":
      return (
        <p className="log-line" title={item.message}>
          {item.message}
        </p>
      );
    case "error":
      return (
        <div className="run-error">
          <strong>{item.code}</strong>
          <p>{item.message}</p>
        </div>
      );
    case "done": {
      // Agents usually end with their summary as a message, so don't print it a second time.
      const repeated = previous?.kind === "message" && previous.text.trim() === item.summary.trim();
      return (
        <section className="transcript-summary">
          <h3>Finished</h3>
          {!repeated && <Prose text={item.summary} />}
          {item.changedFiles.length > 0 && (
            <ul aria-label="Changed files">
              {Array.from(new Set(item.changedFiles), (file) => (
                <li key={file}>
                  <code>{file}</code>
                </li>
              ))}
            </ul>
          )}
        </section>
      );
    }
  }
}

export function Transcript({
  items,
  drafts,
  status,
  ended,
}: {
  items: Item[];
  drafts: Record<string, string>;
  status: RunStatus;
  ended: boolean;
}) {
  const scroller = useRef<HTMLElement>(null);
  const [atEnd, setAtEnd] = useState(true);
  const [expandedTools, setExpandedTools] = useState(new Set<string>());
  const draftItems = Object.entries(drafts);
  const count = items.length + draftItems.length;
  const pulsing = status === "PROVISIONING" || status === "RUNNING";
  const rows = useVirtualizer({
    count,
    getScrollElement: () => scroller.current,
    getItemKey: (index) => (index < items.length ? index : `draft-${draftItems[index - items.length]?.[0]}`),
    estimateSize: () => 60,
    overscan: 8,
    anchorTo: "end",
    followOnAppend: true,
    scrollEndThreshold: 24,
    paddingEnd: 12,
    useFlushSync: false,
    onChange: (instance) => setAtEnd(instance.isAtEnd()),
  });

  function toggle(toolUseId: string) {
    setExpandedTools((current) => {
      const next = new Set(current);
      if (next.has(toolUseId)) next.delete(toolUseId);
      else next.add(toolUseId);
      return next;
    });
  }

  return (
    <div className="panel transcript" data-status={status}>
      <section
        ref={scroller}
        className="transcript-scroll"
        aria-label="Run transcript"
        tabIndex={count > 0 ? 0 : undefined}
      >
        <div className="timeline" style={count ? { height: rows.getTotalSize() } : undefined}>
          {count === 0 && (
            <p className="timeline-empty text-muted">
              {ended ? "This run has no transcript." : "Waiting for the agent to start…"}
            </p>
          )}
          {rows.getVirtualItems().map((row) => {
            const item = items[row.index];
            const draft = draftItems[row.index - items.length];
            const toolId = item?.kind === "tool" ? item.toolUseId : undefined;
            return (
              <div
                className="timeline-row"
                key={row.key}
                ref={rows.measureElement}
                data-index={row.index}
                style={{ transform: `translateY(${row.start}px)` }}
              >
                <span className="timeline-node" aria-hidden="true" />
                {item && (
                  <TranscriptItem
                    item={item}
                    previous={items[row.index - 1]}
                    expanded={toolId !== undefined && expandedTools.has(toolId)}
                    onToggle={() => {
                      if (toolId !== undefined) toggle(toolId);
                    }}
                  />
                )}
                {draft && <Prose text={draft[1]} draft />}
              </div>
            );
          })}
          <span className="timeline-head" data-pulsing={pulsing} aria-hidden="true" />
        </div>
      </section>
      {!atEnd && (
        <div className="transcript-footer">
          <Button size="sm" onClick={() => rows.scrollToEnd()}>
            Jump to latest
          </Button>
        </div>
      )}
    </div>
  );
}
