import type { CommandOutput } from "@mermaide/protocol";
import { t } from "../shared/l10n.ts";
import { Markdown } from "./Markdown.tsx";

export function CommandOutputView({ output, onClose }: { readonly output: CommandOutput; readonly onClose: () => void }) {
  return <section className="command-output" aria-label={t("Command result")}>
    <div className="command-output-heading"><h2>{t("Command result")}</h2><button type="button" className="link-button" onClick={onClose}>{t("Close command result")}</button></div>
    {output.format === "markdown" ? <Markdown id="command-output" text={output.text} streaming={false} /> : <pre tabIndex={0} role="region" aria-label={t("Command output")}>{output.text}</pre>}
  </section>;
}
