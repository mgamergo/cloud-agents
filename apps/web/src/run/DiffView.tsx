import type { RunStatus } from "@ca/contracts";
import { isTerminal } from "@ca/contracts";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { getDiff, isApiStatus, requestMessage } from "../api";
import { Button } from "../ui/Button";
import { cn } from "../ui/cn";
import { Empty } from "../ui/Empty";

type DiffLine = {
  offset: number;
  kind: "add" | "remove" | "context" | "note";
  text: string;
  old: number | null;
  next: number | null;
};
type Hunk = { offset: number; header: string; lines: DiffLine[] };
type FileOperation = { kind: "modified" | "added" | "deleted" } | { kind: "renamed"; from: string };
type DiffFile = {
  offset: number;
  path: string;
  operation: FileOperation;
  similarity?: number;
  hunks: Hunk[];
};

const gitEscapes: Record<string, string> = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};
const utf8 = new TextDecoder();

function gitPath(path: string) {
  if (!path.startsWith('"')) return path;
  // Decode consecutive octal escapes together to preserve UTF-8 filenames.
  return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\./g, (sequence) => {
    if (sequence.length === 2) return gitEscapes[sequence.slice(1)] ?? sequence.slice(1);
    const octets = sequence.match(/[0-7]{3}/g) ?? [];
    return utf8.decode(Uint8Array.from(octets, (octet) => Number.parseInt(octet, 8)));
  });
}

function filePath(header: string) {
  const quoted = / ("b\/.*")$/.exec(header)?.[1];
  if (quoted) return gitPath(quoted).slice(2);
  let split = header.indexOf(" b/");
  while (split >= 0) {
    const path = header.slice(split + 3);
    if (header.slice(2, split) === path) return path;
    const next = header.indexOf(" b/", split + 1);
    if (next < 0) return path;
    split = next;
  }
  return header;
}

export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let hunk: Hunk | undefined;
  let old = 0;
  let next = 0;

  for (const [offset, line] of text.split(/\r?\n/).entries()) {
    if (line.startsWith("diff --git ")) {
      file = { offset, path: filePath(line.slice(11)), operation: { kind: "modified" }, hunks: [] };
      files.push(file);
      hunk = undefined;
    } else if (file && line.startsWith("@@ ")) {
      const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (!range) continue;
      old = Number(range[1]);
      next = Number(range[2]);
      hunk = { offset, header: line, lines: [] };
      file.hunks.push(hunk);
    } else if (hunk) {
      switch (line[0]) {
        case "+":
          hunk.lines.push({ offset, kind: "add", text: line, old: null, next: next++ });
          break;
        case "-":
          hunk.lines.push({ offset, kind: "remove", text: line, old: old++, next: null });
          break;
        case " ":
          hunk.lines.push({ offset, kind: "context", text: line, old: old++, next: next++ });
          break;
        case "\\":
          hunk.lines.push({ offset, kind: "note", text: line, old: null, next: null });
          break;
      }
    } else if (file) {
      if (line.startsWith("+++ ") && line !== "+++ /dev/null") {
        file.path = gitPath(line.slice(4).replace(/\t$/, "")).replace(/^b\//, "");
      } else if (line.startsWith("new file mode ")) {
        file.operation = { kind: "added" };
      } else if (line.startsWith("deleted file mode ")) {
        file.operation = { kind: "deleted" };
      } else if (line.startsWith("rename from ")) {
        file.operation = { kind: "renamed", from: gitPath(line.slice(12)) };
      } else if (line.startsWith("rename to ")) {
        file.path = gitPath(line.slice(10));
      } else {
        const similarity = /^similarity index (\d+)%$/.exec(line)?.[1];
        if (similarity !== undefined) file.similarity = Number(similarity);
      }
    }
  }
  return files;
}

/** The run's diff, or null while it has none. Polls until the run ends, since the diff is uploaded late. */
export function useDiff(runId: string, status: RunStatus | undefined) {
  const terminal = status !== undefined && isTerminal(status);
  return useQuery({
    queryKey: ["diff", runId, terminal],
    queryFn: async ({ signal }) => {
      try {
        return parseDiff(await getDiff(runId, signal));
      } catch (error) {
        if (isApiStatus(error, 404)) return null;
        throw error;
      }
    },
    // The agent's patch is stored when the run starts finalizing.
    enabled: terminal || status === "FINALIZING",
    refetchInterval: (query) => (!terminal && query.state.data === null ? 2_000 : false),
  });
}

function countLines(file: DiffFile, kind: DiffLine["kind"]): number {
  return file.hunks.reduce((sum, hunk) => sum + hunk.lines.filter((line) => line.kind === kind).length, 0);
}

function OperationNote({ file }: { file: DiffFile }) {
  switch (file.operation.kind) {
    case "added":
      return "New file";
    case "deleted":
      return "Deleted";
    case "renamed":
      return (
        <span title={file.similarity === undefined ? undefined : `${file.similarity}% similar`}>
          Renamed from <code>{file.operation.from}</code>
        </span>
      );
    case "modified":
      return null;
  }
}

function DiffFileView({ file }: { file: DiffFile }) {
  return (
    <details open className="group border-b last:border-b-0">
      <summary className="sticky top-0 flex min-h-9 items-center gap-2 bg-sunken px-4 py-1.5 text-sm group-open:border-b">
        <ChevronRight
          size={14}
          aria-hidden="true"
          className="shrink-0 text-muted transition-transform group-open:rotate-90"
        />
        <code className="min-w-0 wrap-anywhere">{file.path}</code>
        <span className="text-xs text-muted">
          <OperationNote file={file} />
        </span>
        <span className="ml-auto flex shrink-0 gap-2 font-mono text-xs">
          <span className="text-ok">+{countLines(file, "add")}</span>
          <span className="text-bad">−{countLines(file, "remove")}</span>
        </span>
      </summary>
      {file.hunks.length === 0 ? (
        <p className="px-4 py-2 text-xs text-muted">No text changes.</p>
      ) : (
        <section className="overflow-x-auto" aria-label={`Changes to ${file.path}`}>
          <div className="min-w-max font-mono text-xs/5">
            {file.hunks.map((hunk) => (
              <div key={hunk.offset}>
                <div className="px-4 py-1 text-muted">{hunk.header}</div>
                {hunk.lines.map((line) => (
                  <div
                    key={line.offset}
                    className={cn(
                      "grid grid-cols-[4ch_4ch_2ch_1fr] pr-4 whitespace-pre",
                      line.kind === "add" && "bg-ok/12",
                      line.kind === "remove" && "bg-bad/10",
                      line.kind === "note" && "text-muted",
                    )}
                  >
                    <span className="text-right text-muted/80 select-none" aria-hidden="true">
                      {line.old}
                    </span>
                    <span className="text-right text-muted/80 select-none" aria-hidden="true">
                      {line.next}
                    </span>
                    <span
                      className={cn(
                        "text-center",
                        line.kind === "add" && "text-ok",
                        line.kind === "remove" && "text-bad",
                      )}
                    >
                      {line.text[0]}
                    </span>
                    <code className="text-[1em]">{line.text.slice(1)}</code>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </section>
      )}
    </details>
  );
}

export function DiffView({ diff, terminal }: { diff: ReturnType<typeof useDiff>; terminal: boolean }) {
  if (diff.isLoading) {
    return (
      <Empty>
        <span role="status">Loading changes…</span>
      </Empty>
    );
  }
  if (diff.isError) {
    return (
      <Empty
        action={
          <Button onClick={() => void diff.refetch()} loading={diff.isFetching}>
            Try again
          </Button>
        }
      >
        <span role="alert">{requestMessage(diff.error, "Could not load the changes.")}</span>
      </Empty>
    );
  }
  if (!diff.data?.length) {
    return (
      <Empty>{terminal ? "This run has no changes." : "Changes appear here when the agent finishes."}</Empty>
    );
  }
  return (
    <div className="max-h-[max(420px,calc(100dvh-420px))] overflow-y-auto">
      {diff.data.map((file) => (
        <DiffFileView key={file.offset} file={file} />
      ))}
    </div>
  );
}
