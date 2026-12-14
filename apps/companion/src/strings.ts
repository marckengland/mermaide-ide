import english from "../l10n/en.json";
export type Message = keyof typeof english;
/** English ships first; community bundles can replace these values without changing views. */
export function t(message: Message, ...args: (string | number)[]): string { return english[message].replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)] ?? "")); }
