/** How much of a page is searched for the charset it names, as in the HTML standard. */
const DECLARATION_BYTES = 1024;

function decoderFor(label: string | undefined): TextDecoder | undefined {
  if (!label) return undefined;
  try {
    return new TextDecoder(label);
  } catch {
    // Not a charset, or one that this runtime was built without.
    return undefined;
  }
}

function byteOrderMark(bytes: Buffer): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return undefined;
}

/** The charset that an HTML or XML document names in its first bytes. */
function declaredCharset(bytes: Buffer): string | undefined {
  const start = bytes.toString("latin1", 0, DECLARATION_BYTES).replace(/<!--[^]*?(?:-->|$)/g, "");
  let label = /^\s*<\?xml\s[^>]*?\sencoding\s*=\s*["']([^"'>]+)/i.exec(start)?.[1];
  for (const [tag] of start.matchAll(/<meta\s[^>]*/gi)) {
    if (label) break;
    // A description can talk about a charset. Only http-equiv sets one through its content.
    if (/\scontent\s*=/i.test(tag) && !/\shttp-equiv\s*=/i.test(tag)) continue;
    label = /[\s;"']charset\s*=\s*["']?\s*([^\s"'>;/]+)/i.exec(tag)?.[1];
  }
  // The declaration was readable as ASCII, so the page can't be UTF-16.
  return label && /^utf-?16/i.test(label) ? "utf-8" : label;
}

/**
 * Decodes a streamed HTTP body in the charset it is written in. As in a browser, a byte
 * order mark comes first, then the Content-Type header, then what an HTML or XML page
 * says about itself. Everything else is UTF-8.
 */
export class ResponseDecoder {
  private decoder?: TextDecoder;
  private readonly named?: TextDecoder;
  private readonly isPage: boolean;
  private held = Buffer.alloc(0);

  constructor(contentType = "") {
    this.named = decoderFor(/;\s*charset\s*=\s*"?([^\s;"]+)/i.exec(contentType)?.[1]);
    this.isPage = /^[^;]*(?:html|xml)|^\s*(?:;|$)/i.test(contentType);
  }

  /** Decode the next chunk, or what is left at the end when there is none. */
  decode(chunk?: Uint8Array): string {
    const options = { stream: chunk !== undefined };
    if (this.decoder) return this.decoder.decode(chunk, options);
    if (chunk) {
      this.held = Buffer.concat([this.held, chunk]);
      if (this.held.length < (this.named || !this.isPage ? 3 : DECLARATION_BYTES)) return "";
    }
    this.decoder = decoderFor(byteOrderMark(this.held)) ?? this.named
      ?? (this.isPage ? decoderFor(declaredCharset(this.held)) : undefined) ?? new TextDecoder();
    return this.decoder.decode(this.held, options);
  }
}
