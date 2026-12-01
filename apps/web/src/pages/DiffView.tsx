import type { RunStatus } from "@ca/contracts";
import { isTerminal } from "@ca/contracts";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { getDiff, isApiStatus, requestMessage } from "../api";
import { Button } from "../ui/Button";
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

function OperationNote({ file }: { file: DiffFile }) {
  switch (file.operation.kind) {
    case "added":
      return <span className="text-sm text-muted">Added</span>;
    case "deleted":
      return <span className="text-sm text-muted">Deleted</span>;
    case "renamed":
      return (
        <span
          className="text-sm text-muted"
          title={file.similarity === undefined ? undefined : `${file.similarity}% similar`}
        >
          Renamed from <code>{file.operation.from}</code>
        </span>
      );
    case "modified":
      return null;
  }
}

export function DiffView({ runId, status }: { runId: string; status: RunStatus }) {
  const terminal = isTerminal(status);
  const diff = useQuery({
    queryKey: ["diff", runId, terminal],
    queryFn: async ({ signal }) => {
      try {
        return await getDiff(runId, signal);
      } catch (error) {
        if (isApiStatus(error, 404)) return null;
        throw error;
      }
    },
    refetchInterval: (query) => (!terminal && query.state.data === null ? 2_000 : false),
  });
  const files = useMemo(() => parseDiff(diff.data ?? ""), [diff.data]);

  if (diff.isPending)
    return (
      <Empty>
        <span role="status">Loading diff…</span>
      </Empty>
    );
  if (diff.isError)
    return (
      <Empty
        action={
          <Button onClick={() => void diff.refetch()} loading={diff.isFetching}>
            Try again
          </Button>
        }
      >
        <span role="alert">{requestMessage(diff.error, "Could not load the diff.")}</span>
      </Empty>
    );
  if (files.length === 0)
    return (
      <Empty>
        {diff.data === null && !terminal ? "Waiting for the diff…" : "The agent made no changes."}
      </Empty>
    );

  return (
    <div className="grid gap-4">
      {files.map((file) => (
        <section className="panel diff-file" key={file.offset} aria-label={file.path}>
          <h3>
            <code>{file.path}</code> <OperationNote file={file} />
          </h3>
          {file.hunks.length === 0 && file.operation.kind === "modified" && (
            <p className="diff-note">No text changes.</p>
          )}
          {file.hunks.length > 0 && (
            <section className="diff-scroll" aria-label={`Changes to ${file.path}`}>
              <div className="diff-content">
                {file.hunks.map((hunk) => (
                  <div key={hunk.offset}>
                    <div className="diff-hunk">{hunk.header}</div>
                    {hunk.lines.map((line) => (
                      <div key={line.offset} className="diff-line" data-kind={line.kind}>
                        <span className="diff-gutter" aria-hidden="true">
                          {line.old}
                        </span>
                        <span className="diff-gutter" aria-hidden="true">
                          {line.next}
                        </span>
                        <code>{line.text}</code>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </section>
          )}
        </section>
      ))}
    </div>
  );
}
