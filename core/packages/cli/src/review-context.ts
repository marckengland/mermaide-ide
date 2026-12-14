/** Preserve diff structure while redacting raw file content before JSON escapes it. */
export function reviewContext<T extends { path: string; status: string; hunks: readonly { lines: readonly string[] }[] }>(files: readonly T[], redact: (text: string, file: string) => string): string {
  return JSON.stringify(files.map((file) => ({ path: file.path, status: file.status, hunks: file.hunks.map((hunk) => ({ ...hunk, lines: redact(hunk.lines.join("\n"), file.path).split("\n") })) })));
}
