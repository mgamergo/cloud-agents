/** Pull request titles describe the requested change, not the model's conversational wrapping. */
export function derivePullRequestTitle(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => {
      const clean = line
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[.\s]+$/, "");
      return /^[\p{P}\p{S}\s]+$/u.test(clean) ? "" : clean;
    })
    .find(Boolean);
  if (!firstLine) return "Changes from Cloud Agents";
  if (firstLine.length <= 100) return firstLine;
  const cut = firstLine.slice(0, 97);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 60)).trimEnd()}…`;
}
