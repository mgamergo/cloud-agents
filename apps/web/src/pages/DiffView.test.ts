import { expect, it } from "vitest";
import { parseDiff } from "./DiffView";

it("retains rename, addition, and deletion metadata for files with no text hunks", () => {
  const patch = String.raw`diff --git "a/old caf\303\251.txt" b/new name.txt
similarity index 100%
rename from "old caf\303\251.txt"
rename to new name.txt
diff --git a/added.txt b/added.txt
new file mode 100644
index 0000000..e69de29
diff --git a/deleted.txt b/deleted.txt
deleted file mode 100644
index e69de29..0000000
`;

  expect(parseDiff(patch)).toMatchObject([
    {
      path: "new name.txt",
      operation: { kind: "renamed", from: "old café.txt" },
      similarity: 100,
      hunks: [],
    },
    { path: "added.txt", operation: { kind: "added" }, hunks: [] },
    { path: "deleted.txt", operation: { kind: "deleted" }, hunks: [] },
  ]);
});

it("preserves line numbers and content for a renamed file with a text hunk", () => {
  const patch = `diff --git a/a.txt b/b.txt
similarity index 50%
rename from a.txt
rename to b.txt
--- a/a.txt
+++ b/b.txt
@@ -2,2 +2,2 @@
 unchanged
-old
+new
`;
  expect(parseDiff(patch)).toMatchObject([
    {
      path: "b.txt",
      operation: { kind: "renamed", from: "a.txt" },
      hunks: [
        {
          lines: [
            { kind: "context", old: 2, next: 2, text: " unchanged" },
            { kind: "remove", old: 3, next: null, text: "-old" },
            { kind: "add", old: null, next: 3, text: "+new" },
          ],
        },
      ],
    },
  ]);
});
