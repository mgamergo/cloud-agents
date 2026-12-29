import type { RunStatus } from "@ca/contracts";
import { isTerminal } from "@ca/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { LucideIcon } from "lucide-react";
import {
  ChevronRight,
  CircleAlert,
  FileText,
  FlaskConical,
  LoaderCircle,
  Pencil,
  Terminal,
} from "lucide-react";
import type { ReactNode, Ref } from "react";
import { useId, useImperativeHandle, useRef, useState } from "react";
import { formatPreciseDuration } from "../format";
import type { Item, ToolItem } from "../stream/reducer";
import { Button } from "../ui/Button";
import { cn } from "../ui/cn";
import { Empty } from "../ui/Empty";
import { summarizeTool, type ToolKind } from "./tool";

export type TranscriptHandle = { reveal: (item: number) => void };

const toolIcons: Record<ToolKind, LucideIcon> = {
  read: FileText,
  edit: Pencil,
  command: Terminal,
  test: FlaskConical,
};

function CodeSpans({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    parts.push(
      text.slice(offset, match.index),
      <code key={match.index} className="rounded bg-hover px-1 py-0.5">
        {match[1]}
      </code>,
    );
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
    <div className="grid max-w-[75ch] gap-2 wrap-anywhere whitespace-pre-wrap">
      {paragraphs.map((paragraph, index) => (
        <p key={paragraph.start}>
          <CodeSpans text={paragraph.text} />
          {draft && index === paragraphs.length - 1 && <span className="caret" aria-hidden="true" />}
        </p>
      ))}
    </div>
  );
}

function ToolRow({
  item,
  runEnded,
  expanded,
  onToggle,
}: {
  item: ToolItem;
  runEnded: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const id = useId();
  const { kind, state, verb, target, durationMs } = summarizeTool(item, runEnded);
  const Icon = state === "running" ? LoaderCircle : toolIcons[kind];
  const { result } = item;
  return (
    <div className={cn("overflow-hidden rounded-md border", state === "failed" && "border-bad/40")}>
      <button
        type="button"
        className="flex h-9 w-full items-center gap-2 px-3 text-left text-sm transition-colors not-disabled:hover:bg-hover"
        aria-expanded={expanded}
        aria-controls={id}
        disabled={!result}
        onClick={onToggle}
      >
        <Icon
          size={14}
          aria-hidden="true"
          className={cn(
            "shrink-0",
            state === "running" ? "animate-spin text-run" : state === "failed" ? "text-bad" : "text-muted",
            kind === "test" && state === "ok" && "text-ok",
          )}
        />
        {verb && <span className="shrink-0">{verb}</span>}
        <code className="min-w-0 flex-1 truncate" title={target}>
          {target}
        </code>
        {state === "failed" && <span className="shrink-0 text-xs font-medium text-bad">Failed</span>}
        {kind === "test" && state === "ok" && (
          <span className="shrink-0 text-xs font-medium text-ok">Passed</span>
        )}
        {state === "stopped" && <span className="shrink-0 text-xs text-muted">Stopped</span>}
        {durationMs !== null && (
          <span className="shrink-0 text-xs text-muted tabular-nums">
            {formatPreciseDuration(durationMs)}
          </span>
        )}
        <ChevronRight
          size={14}
          aria-hidden="true"
          className={cn(
            "shrink-0 text-muted transition-transform",
            expanded && "rotate-90",
            !result && "invisible",
          )}
        />
      </button>
      {result && (
        <div id={id} hidden={!expanded} className="border-t bg-sunken">
          <pre
            className="max-h-80 overflow-auto px-3 py-2 text-xs/5 wrap-anywhere whitespace-pre-wrap"
            tabIndex={expanded ? 0 : -1}
          >
            {result.output || "No output"}
          </pre>
          {result.truncated && (
            <p className="border-t px-3 py-1.5 text-xs text-muted">This output was truncated.</p>
          )}
        </div>
      )}
    </div>
  );
}

function TranscriptItem({
  item,
  previous,
  runEnded,
  expanded,
  onToggle,
}: {
  item: Item;
  previous: Item | undefined;
  runEnded: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  switch (item.kind) {
    case "message":
      return <Prose text={item.text} />;
    case "tool":
      return <ToolRow item={item} runEnded={runEnded} expanded={expanded} onToggle={onToggle} />;
    case "log":
      return (
        <p className="truncate font-mono text-xs text-muted" title={item.message}>
          {item.message}
        </p>
      );
    case "error":
      if (item.code === "cancelled") return <p className="text-sm text-muted">Run cancelled.</p>;
      return (
        <div className="flex gap-2 rounded-md border border-bad/40 px-3 py-2 text-sm">
          <CircleAlert size={14} className="mt-[3px] shrink-0 text-bad" aria-hidden="true" />
          <p className="min-w-0 wrap-anywhere">
            {item.message} <code className="text-muted">{item.code}</code>
          </p>
        </div>
      );
    case "done": {
      // Agents usually end with their summary as a message, so don't print it a second time.
      const repeated = previous?.kind === "message" && previous.text.trim() === item.summary.trim();
      const files = Array.from(new Set(item.changedFiles));
      return (
        <section className="grid gap-2 border-t pt-3">
          <h3 className="text-sm">
            {files.length === 0
              ? "Finished without changes"
              : `Finished with ${files.length} changed ${files.length === 1 ? "file" : "files"}`}
          </h3>
          {!repeated && <Prose text={item.summary} />}
          {files.length > 0 && (
            <ul aria-label="Changed files" className="text-sm">
              {files.map((file) => (
                <li key={file} className="wrap-anywhere">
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
  ref,
}: {
  items: Item[];
  drafts: Record<string, string>;
  status: RunStatus;
  ended: boolean;
  ref?: Ref<TranscriptHandle>;
}) {
  const scroller = useRef<HTMLElement>(null);
  const [atEnd, setAtEnd] = useState(true);
  const [expandedTools, setExpandedTools] = useState<ReadonlySet<string>>(new Set());
  const draftItems = Object.entries(drafts);
  const count = items.length + draftItems.length;
  const rows = useVirtualizer({
    count,
    getScrollElement: () => scroller.current,
    getItemKey: (index) => (index < items.length ? index : `draft-${draftItems[index - items.length]?.[0]}`),
    estimateSize: () => 48,
    overscan: 8,
    anchorTo: "end",
    followOnAppend: true,
    scrollEndThreshold: 24,
    paddingStart: 12,
    paddingEnd: 12,
    useFlushSync: false,
    onChange: (instance) => setAtEnd(instance.isAtEnd()),
  });

  function setExpanded(toolUseId: string, expanded: boolean) {
    setExpandedTools((current) => {
      const next = new Set(current);
      if (expanded) next.add(toolUseId);
      else next.delete(toolUseId);
      return next;
    });
  }

  useImperativeHandle(ref, () => ({
    reveal(index) {
      const item = items[index];
      if (item?.kind === "tool" && item.result) setExpanded(item.toolUseId, true);
      rows.scrollToIndex(index, { align: "start" });
      scroller.current?.scrollIntoView({ block: "nearest" });
    },
  }));

  if (count === 0) {
    return (
      <Empty>
        {ended
          ? "This run has no transcript."
          : status === "QUEUED"
            ? "Waiting for a free worker."
            : "Starting the sandbox."}
      </Empty>
    );
  }

  return (
    <div className="relative">
      <section
        ref={scroller}
        className="max-h-[max(420px,calc(100dvh-420px))] overflow-auto"
        aria-label="Transcript"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region needs keyboard access.
        tabIndex={0}
      >
        <div className="relative" style={{ height: rows.getTotalSize() }}>
          {rows.getVirtualItems().map((row) => {
            const item = items[row.index];
            const draft = draftItems[row.index - items.length];
            const toolId = item?.kind === "tool" ? item.toolUseId : undefined;
            const expanded = toolId !== undefined && expandedTools.has(toolId);
            return (
              <div
                className="absolute inset-x-0 top-0 px-4 py-1.5"
                key={row.key}
                ref={rows.measureElement}
                data-index={row.index}
                style={{ transform: `translateY(${row.start}px)` }}
              >
                {item && (
                  <TranscriptItem
                    item={item}
                    previous={items[row.index - 1]}
                    runEnded={isTerminal(status)}
                    expanded={expanded}
                    onToggle={() => {
                      if (toolId !== undefined) setExpanded(toolId, !expanded);
                    }}
                  />
                )}
                {draft && <Prose text={draft[1]} draft />}
              </div>
            );
          })}
        </div>
      </section>
      {!atEnd && !isTerminal(status) && (
        <Button
          className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-md"
          onClick={() => rows.scrollToEnd()}
        >
          Jump to latest
        </Button>
      )}
    </div>
  );
}
