// Plain HTML stand-ins for webview/shared/controls.tsx in Node tests (see vitest.config.ts).
// Same names and the props the views use; the real @vscode-elements run in the built app.
import type { ReactNode } from "react";

type Common = { readonly children?: ReactNode; readonly id?: string; readonly "aria-label"?: string };

export function Button({ children, secondary, type, disabled, onClick, ...rest }: Common & { readonly secondary?: boolean; readonly type?: "submit" | "button"; readonly disabled?: boolean; readonly onClick?: () => void }) {
  return (
    <button type={type ?? "button"} data-secondary={secondary ? "" : undefined} disabled={disabled} onClick={onClick} {...rest}>
      {children}
    </button>
  );
}

export function Badge({ children, variant }: Common & { readonly variant?: string }) {
  return <span data-badge={variant ?? "default"}>{children}</span>;
}

export function Option({ children, value }: Common & { readonly value: string }) {
  return <option value={value}>{children}</option>;
}

export function ProgressRing(props: Common) {
  return <span role="progressbar" aria-label={props["aria-label"]} />;
}

export function Select({ children, value, label, onChange }: Common & { readonly value: string; readonly label?: string; readonly onChange?: (event: { readonly target: EventTarget | null }) => void }) {
  return (
    <select value={value} aria-label={label} onChange={onChange}>
      {children}
    </select>
  );
}

export function TextField({ id, type, value, placeholder, onInput }: Common & { readonly type?: string; readonly value?: string; readonly autocomplete?: string; readonly placeholder?: string; readonly onInput?: (event: { readonly target: EventTarget | null }) => void }) {
  return <input id={id} type={type} value={value} placeholder={placeholder} onInput={onInput} readOnly={!onInput} />;
}
