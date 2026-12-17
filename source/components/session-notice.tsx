import React from "react";
import { stripVTControlCharacters } from "node:util";
import { Text } from "../ink/index.js";
import { terminalRelativePaths } from "../utils/display-path.js";
import { visualLen } from "../utils/wrap-text.js";

export interface SessionNotice {
  severity: "error" | "warning";
  text: string;
  actionHint?: string;
}

export function formatSessionNotice({ severity, text, actionHint }: SessionNotice): string {
  const label = severity === "error" ? "Error" : "Warning";
  const plain = terminalRelativePaths(stripVTControlCharacters(text).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, "")).trim();
  const body = new RegExp(`^${label}:`, "i").test(plain) ? plain.slice(label.length + 1).trimStart() : plain;
  const prefix = actionHint ? `${label} (${actionHint})` : label;
  return `${prefix}: ${body}`;
}

/** One reserved footer row: notices never resize the transcript or take input. */
export default function SessionNoticeLine({ notices, columns }: { notices: SessionNotice[]; columns: number }) {
  const latest = notices[0];
  if (!latest) return <Text> </Text>;

  const summary = formatSessionNotice(latest).replace(/\s+/g, " ");
  const hasDetails = notices.length > 1 || visualLen(summary) > columns;
  const label = latest.severity === "error" ? "Error" : "Warning";
  const prefix = latest.actionHint ? `${label} (${latest.actionHint})` : label;
  const body = summary.slice(prefix.length + 1).trimStart();
  const fullHint = `${prefix} · /notices`;
  const baseHint = `${label} · /notices`;
  const hint = latest.actionHint && visualLen(fullHint) <= columns ? fullHint : baseHint;
  // Truncation cuts the tail, so the summary shrinks first. Once that would
  // reach the command (or leave "/notices…"), show less instead: the hint alone,
  // then the bare command, then only the label when the command cannot fit.
  const spare = columns - visualLen(hint);
  const text = !hasDetails ? summary
    : spare >= 2 ? `${hint}: ${body}`
    : spare >= 0 ? hint
    : columns >= "/notices".length ? "/notices"
    : label;
  return <Text color={latest.severity === "error" ? "red" : "yellow"} wrap="truncate-end">{text}</Text>;
}
