import DOMPurify from "dompurify";
import { marked } from "marked";
import { useMemo } from "react";

marked.setOptions({
  gfm: true,
  breaks: true,
});

interface MarkdownViewProps {
  content: string;
  streaming?: boolean;
}

export function MarkdownView({ content, streaming = false }: MarkdownViewProps) {
  const sanitizedHtml = useMemo(() => {
    if (!content) return "";
    const raw = marked.parse(content, { async: false });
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
