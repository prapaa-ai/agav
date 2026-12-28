import DOMPurify from "dompurify";
import { marked } from "marked";
import { useMemo } from "react";
import { renderMathInMarkdown } from "../../../../../../source/components/markdown-math";

marked.setOptions({
  gfm: true,
  breaks: true,
});

// Encode ASCII punctuation so marked treats math as text, even pipes in table cells.
function protectMath(rendered: string): string {
  return rendered.replace(/[!-/:-@\[-`{-~]/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

interface MarkdownViewProps {
  content: string;
  streaming?: boolean;
}

export function MarkdownView({ content, streaming = false }: MarkdownViewProps) {
  const sanitizedHtml = useMemo(() => {
    if (!content) return "";
    const raw = marked.parse(renderMathInMarkdown(content, protectMath), { async: false });
    return DOMPurify.sanitize(typeof raw === "string" ? raw : "");
  }, [content]);

  if (!content && streaming) {
    return (
      <div className="md-empty-streaming">
        <span className="cursor-dot" /> Waiting for response…
      </div>
    );
  }

  return (
    <div className={streaming ? "markdown-body is-streaming" : "markdown-body"}>
      <div dangerouslySetInnerHTML={{ __html: sanitizedHtml }} />
    </div>
  );
}
