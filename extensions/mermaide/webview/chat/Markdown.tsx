// Chat Markdown (R1.6): GitHub-flavored Markdown (tables, task lists, strikethrough), code
// highlighted with Shiki, and Mermaid diagrams behind the guard. Rendered block by block
// (blocks.ts), so a streaming reply re-renders only the block still being written.
import { createContext, memo, useContext, useMemo } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { t } from "../shared/l10n.ts";
import { splitBlocks } from "./blocks.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { MermaidBlock } from "./MermaidBlock.tsx";

/** Per block: whether it's closed, and a key for its diagrams' last good drawing. */
export const WorkspaceLinkContext = createContext<((href: string) => void) | undefined>(undefined);

function SourceLink({ href, children }: { readonly href?: string | undefined; readonly children?: import("react").ReactNode }) {
  const open = useContext(WorkspaceLinkContext);
  const workspace = href && !href.startsWith("#") && (!/^[a-z][a-z0-9+.-]*:/i.test(href) || /^file:/i.test(href));
  return <a href={href} onClick={workspace && open ? (event) => { event.preventDefault(); open(href); } : undefined}>{children}</a>;
}

const BlockContext = createContext<{ readonly closed: boolean; readonly key: string }>({ closed: true, key: "" });

type HastNode = NonNullable<ExtraProps["node"]>;
type HastChild = HastNode["children"][number];

function textOf(node: HastNode | HastChild): string {
  if (node.type === "text") return node.value;
  if (node.type === "element") return node.children.map(textOf).join("");
  return "";
}

/** A fenced or indented code block's language and code, from the `<pre><code class="language-x">` react-markdown builds. */
function codeOf(node: HastNode | undefined): { readonly lang: string; readonly code: string } {
  const code = node?.children.find((child) => child.type === "element" && child.tagName === "code");
  if (!code || code.type !== "element") return { lang: "", code: node ? textOf(node) : "" };
  const classes = code.properties.className;
  const names = Array.isArray(classes) ? classes.map(String) : [];
  const lang = names.find((name) => name.startsWith("language-"))?.slice("language-".length) ?? "";
  // The fence's final newline isn't part of the code.
  return { lang, code: textOf(code).replace(/\n$/, "") };
}

function Pre({ node }: ExtraProps) {
  const { closed, key } = useContext(BlockContext);
  const { lang, code } = codeOf(node);
  const offset = node?.position?.start.offset ?? 0;
  if (lang.toLowerCase() === "mermaid") return <MermaidBlock blockKey={`${key}:${offset}`} source={code} closed={closed} />;
  return <CodeBlock lang={lang} code={code} closed={closed} />;
}

const components: Components = {
  a: ({ href, children }) => <SourceLink href={href}>{children}</SourceLink>,
  pre: Pre,
  // Wide tables scroll sideways and can be scrolled from the keyboard.
  table: ({ node: _node, ...props }) => (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={t("Table")}>
      <table {...props} />
    </div>
  ),
  // Task-list boxes are read-only; the name says which state they show.
  input: ({ node: _node, type, checked, ...props }) =>
    type === "checkbox" ? <input type="checkbox" checked={Boolean(checked)} disabled readOnly aria-label={checked ? t("Done") : t("Not done")} /> : <input type={type} {...props} />,
  // The CSP blocks remote images, so an image shows as a link to it.
  img: ({ src, alt }) => (typeof src === "string" && src ? <SourceLink href={src}>{alt || src}</SourceLink> : <span>{alt}</span>),
};

const remarkPlugins = [remarkGfm];

const BlockView = memo(function BlockView({ text, closed, blockKey }: { readonly text: string; readonly closed: boolean; readonly blockKey: string }) {
  const context = useMemo(() => ({ closed, key: blockKey }), [closed, blockKey]);
  return (
    <BlockContext.Provider value={context}>
      <ReactMarkdown remarkPlugins={remarkPlugins} components={components} urlTransform={(url) => /^file:/i.test(url) ? url : defaultUrlTransform(url)} skipHtml>
        {text}
      </ReactMarkdown>
    </BlockContext.Provider>
  );
});

/** Render Markdown that may still be streaming. Closed blocks don't re-render as text arrives. */
export const Markdown = memo(function Markdown({ id, text, streaming }: { readonly id: string; readonly text: string; readonly streaming: boolean }) {
  const blocks = useMemo(() => splitBlocks(text, streaming), [text, streaming]);
  return (
    <div className="markdown">
      {blocks.map((block, index) => (
        <BlockView key={index} blockKey={`${id}:${index}`} text={block.text} closed={block.closed} />
      ))}
    </div>
  );
});
