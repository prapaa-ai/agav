/** Text of a file that is about to be edited, and the encoding to write it back with. */
export interface EditableText {
  text: string;
  encoding: "utf-8" | "latin1";
}

/**
 * Decode a file so that writing the text back keeps every byte that was not edited.
 * Latin-1 maps each byte to one character, so it does that for any file that is not
 * valid UTF-8. Decoding such a file as UTF-8 would turn the other bytes into U+FFFD.
 */
export function decodeEditableText(bytes: Buffer): EditableText {
  try {
    // ignoreBOM keeps a byte order mark in the text, so it is written back too.
    return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), encoding: "utf-8" };
  } catch {
    return { text: bytes.toString("latin1"), encoding: "latin1" };
  }
}

/** Whether `text` can be written in `encoding`; Buffer would cut other characters down to one byte. */
export function canEncode(text: string, encoding: EditableText["encoding"]): boolean {
  return encoding === "utf-8" || !/[^\u0000-\u00ff]/.test(text);
}
