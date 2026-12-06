/** Pull request titles describe the requested change, not the model's conversational wrapping. */
export function derivePullRequestTitle(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[.\s]+$/, ""),
    )
    .find(Boolean);
  if (!firstLine) return "Apply agent changes";
  if (firstLine.length <= 100) return firstLine.replace(/[.\s]+$/, "");
  const cut = firstLine.slice(0, 97);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 60)).trimEnd()}…`;
}
