/** The `value` of the control that fired `event` (vscode-elements controls and native inputs). */
export function valueOf(event: { readonly target: EventTarget | null }): string {
  const target = event.target;
  if (typeof target !== "object" || target === null || !("value" in target)) return "";
  return typeof target.value === "string" ? target.value : "";
}

/** Narrow a string to one of `options`, or undefined. */
export function oneOf<T extends string>(value: string, options: readonly T[]): T | undefined {
  return options.find((option) => option === value);
}
