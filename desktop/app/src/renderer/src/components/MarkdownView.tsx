import DOMPurify from "dompurify";
import { marked } from "marked";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { prepareMathForHtml } from "../../../../../../source/components/markdown-math-html";

marked.setOptions({
  gfm: true,
  breaks: true,
});

interface MarkdownViewProps {
  content: string;
  streaming?: boolean;
}

export function MarkdownView({ content, streaming = false }: MarkdownViewProps) {
  const body = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<Parameters<typeof prepareMathForHtml>[1]>();
  const hasDisplay = content.includes("$$") || content.includes("\\[");
  useLayoutEffect(() => {
    const element = body.current;
    if (!hasDisplay || !element) return;
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return;
    // Measure the same font as the reply, including fallback glyphs and accents.
    const measure = (text: string) => ctx.measureText(text).width;
    const update = () => {
      const style = getComputedStyle(element);
      ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      setLayout({ width: element.getBoundingClientRect().width, measure });
    };
    update();
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      // Streaming changes the height frequently without changing the width.
      setLayout(prev => prev?.width === width ? prev : { width, measure });
    });
    observer.observe(element);
    document.fonts.addEventListener("loadingdone", update);
    return () => {
      observer.disconnect();
      document.fonts.removeEventListener("loadingdone", update);
    };
  }, [hasDisplay]);

  const sanitizedHtml = useMemo(() => {
    if (!content) return "";
    const math = prepareMathForHtml(content, hasDisplay ? layout : undefined);
    const raw = marked.parse(math, { async: false });
    return DOMPurify.sanitize(typeof raw === "string" ? raw : "");
  }, [content, hasDisplay, layout]);

  if (!content && streaming) {
    return (
      <div className="md-empty-streaming">
        <span className="cursor-dot" /> Waiting for response…
      </div>
    );
  }

  return (
    <div ref={body} className={streaming ? "markdown-body is-streaming" : "markdown-body"}>
      <div dangerouslySetInnerHTML={{ __html: sanitizedHtml }} />
    </div>
  );
}
