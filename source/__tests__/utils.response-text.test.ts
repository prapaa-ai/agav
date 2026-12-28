import { describe, expect, it } from "vitest";
import { ResponseDecoder } from "../utils/response-text.js";

/** The bytes of an ASCII string, with `{…}` for the bytes of other text in hexadecimal. */
function bytes(source: string): Buffer {
  return Buffer.concat(source.split(/[{}]/).map((part, index) => Buffer.from(part, index % 2 ? "hex" : "latin1")));
}

function decode(body: Buffer, contentType?: string, size = body.length || 1): string {
  const decoder = new ResponseDecoder(contentType);
  let text = "";
  for (let start = 0; start < body.length; start += size) text += decoder.decode(body.subarray(start, start + size));
  return text + decoder.decode();
}

const KOI8 = "{f0d2c9d7c5d4}"; // Привет
const CP1251 = "{cff0e8e2e5f2}"; // Привет
const SHIFT_JIS = "{89bf8a69}"; // 価格

describe("ResponseDecoder", () => {
  it.each([
    ["text/html; charset=koi8-r", KOI8, "Привет"],
    ["text/html;charset=Windows-1251", CP1251, "Привет"],
    ['text/plain; charset="shift_jis"', SHIFT_JIS, "価格"],
    ["application/json; charset=euc-kr", '"{c7d1b1b9beee}"', '"한국어"'],
    ["text/csv; header=present; charset=ISO-8859-1", "caf{e9}", "café"],
  ])("uses the charset in %s", (contentType, source, expected) => {
    expect(decode(bytes(source), contentType)).toBe(expected);
  });

  it.each([
    [`<html><head><meta charset="shift_jis"><title>${SHIFT_JIS}`, "価格"],
    [`<META CHARSET=Windows-1251 /><title>${CP1251}`, "Привет"],
    [`<meta http-equiv="Content-Type" content="text/html; charset=koi8-r"/><title>${KOI8}`, "Привет"],
    [`<meta content='text/html;charset=gb2312' http-equiv=content-type><title>{d6d0cec4}`, "中文"],
    [`<?xml version="1.0" encoding="windows-1251"?><title>${CP1251}`, "Привет"],
    [`<meta name="description" content="charset=koi8-r"><meta charset="windows-1251"><title>${CP1251}`, "Привет"],
    [`<!-- <meta charset="koi8-r"> --><meta charset="windows-1251"><title>${CP1251}`, "Привет"],
  ])("uses the charset that a page names: %s", (source, expected) => {
    const body = bytes(source);
    for (const contentType of ["text/html", "application/xhtml+xml; profile=x", "", undefined]) {
      expect(decode(body, contentType).split("<title>")[1]).toBe(expected);
    }
    expect(decode(body, "text/html", 1).split("<title>")[1]).toBe(expected);
  });

  it("prefers a byte order mark to the header, and the header to the page", () => {
    const page = `<meta charset="koi8-r">${CP1251}`;
    expect(decode(bytes(page), "text/html; charset=windows-1251")).toBe('<meta charset="koi8-r">Привет');
    expect(decode(bytes("{efbbbf}{c3a9}"), "text/html; charset=koi8-r")).toBe("é");
    expect(decode(bytes("{fffe6800e900}"), "text/plain", 1)).toBe("hé");
    expect(decode(bytes("{feff006800e9}"))).toBe("hé");
  });

  it.each([
    // Text that is not a page keeps its bytes' meaning, whatever it talks about.
    ["text/plain", '<meta charset="koi8-r">{c3a9}'],
    ["application/json", '"<meta charset=koi8-r>{c3a9}"'],
    // Names that no decoder has, and one that can't be true.
    ["text/html; charset=nonsense", "{c3a9}"],
    ["text/html", '<meta charset="nonsense">{c3a9}'],
    ["text/html", '<meta charset="utf-16">{c3a9}'],
    ["text/html; charset=", "{c3a9}"],
    // The search ends after 1,024 bytes.
    ["text/html", `${" ".repeat(1024)}<meta charset="koi8-r">{c3a9}`],
    ["text/html", "<!-- <meta charset=koi8-r> {c3a9}"],
  ])("falls back to UTF-8 for %s: %s", (contentType, source) => {
    for (const size of [1, 5000]) {
      expect(decode(bytes(source), contentType, size)).toBe(source.replace("{c3a9}", "é"));
    }
  });

  it("returns text as soon as the charset is known", () => {
    const decoder = new ResponseDecoder("text/html");
    expect(decoder.decode(Buffer.alloc(1023, "a"))).toBe("");
    expect(decoder.decode(Buffer.from("b"))).toBe(`${"a".repeat(1023)}b`);
    expect(decoder.decode(Buffer.from("c"))).toBe("c");
    expect(new ResponseDecoder("text/plain").decode(Buffer.from("abc"))).toBe("abc");
    expect(new ResponseDecoder("text/html").decode()).toBe("");
  });
});
