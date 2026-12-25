import React, { useEffect, useRef, useState } from "react";
import { Box, Text, ScrollBox, useInput, usePaste, useStdout, measureElement } from "../ink/index.js";
import { HoverText, pointerSelect, usePointerMotion } from "./hover-text.js";
import type { DOMElement, ScrollBoxControls } from "../ink/index.js";
import { subscribeClipboardCopy } from "../ink/termio/clipboard.js";
import type { ClipboardNotice } from "../ink/termio/clipboard.js";
import type { ResourceAdapter, ResourceItem } from "../resources/types.js";
import { filterResources, resourcePage } from "../resources/types.js";
import { useSearch, SearchBar } from "./agents-search.js";
import { wheelSelect, stepIndex } from "./wheel-select.js";
import wrapText from "../ink/wrap-text.js";
import { HINT_SEPARATOR, joinHints, keyHint } from "../utils/key-labels.js";

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function dropLastGrapheme(text: string): string {
  const segments = [...graphemeSegmenter.segment(text)];
  if (segments.length === 0) return "";
  return text.slice(0, segments[segments.length - 1]!.index);
}

/** Returned by an action to open its own read-only view (e.g. a report) in the detail pane. */
export interface ResourceActionView {
  detail: string;
}

export interface ResourceAction {
  key: string;
  label: string;
  /** Hidden and ignored for items it returns false for (items are never passed when none is selected). */
  when?(item: ResourceItem): boolean;
  /** Footer text replacing `key: label` (keeps the hint line short); "" hides it from the footer. */
  hint?: string;
  /** Also available from the detail view, acting on the inspected item. */
  inDetail?: boolean;
  /** Ask y/n with this text before running (for permanent operations). */
  confirm?: string;
  /** A list action that ignores the selected item, even when asking for confirmation. */
  listWide?: boolean;
  run(item: ResourceItem | undefined): void | string | ResourceActionView | Promise<void | string | ResourceActionView>;
}

export function ResourceManager({ adapter, onExit, actions = [], onBusyChange, height, prompt, promptDetails, refreshIntervalMs, emptyText }: {
  adapter: ResourceAdapter;
  onExit(): void;
  actions?: ResourceAction[];
  onBusyChange?(busy: boolean): void;
  height?: number;
  /** Shown in place of "Working…" while a running action awaits a decision from the parent. */
  prompt?: string;
  /** Full terms for `prompt`; they scroll above the always-visible `controls` line, which replaces `prompt`. */
  promptDetails?: { lines: string[]; controls: string };
  /** Re-list (and re-fetch an inspected item) on this interval, keeping the selection and detail scroll. */
  refreshIntervalMs?: number;
  /** Shown when the (filtered) list is empty. */
  emptyText?: string;
}) {
  const [items, setItems] = useState<ResourceItem[]>([]);
  const [index, setIndex] = useState(0);
  const [view, setView] = useState<"list" | "detail" | "create" | "edit" | "delete">("list");
  const [detail, setDetail] = useState<ResourceItem>();
  // What the y/n "delete" view will run; set by `d` or by an action that declares `confirm`.
  const [pendingConfirm, setPendingConfirm] = useState<{ label: string; text: string; run(): Promise<void | string>; doneLabel: string }>();
  const confirmOrigin = useRef<{ view: "list" | "detail"; scrollOffset: number }>({ view: "list", scrollOffset: Number.POSITIVE_INFINITY });
  const [values, setValues] = useState<Record<string, string>>({});
  const [fieldIndex, setFieldIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const [status, setStatus] = useState("");
  const [copyNotice, setCopyNotice] = useState<ClipboardNotice | null>(null);
  const copyNoticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const { stdout } = useStdout();
  const [{ rows, columns }, setTerminalSize] = useState(() => ({ rows: stdout.rows || 24, columns: Math.max(1, stdout.columns || 80) }));
  const scroll = useRef<ScrollBoxControls | null>(null);
  const [scrollOffset, setScrollOffset] = useState(Number.POSITIVE_INFINITY);
  const promptScroll = useRef<ScrollBoxControls | null>(null);
  const [promptOffset, setPromptOffset] = useState(Number.POSITIVE_INFINITY);
  const { searchQuery, searching, handleSearchKey, handleSearchPaste, startSearch } = useSearch();
  const availableRows = height ?? Math.max(8, rows - 2);
  // Measure the actual slot Yoga allocates for the scrollable content instead of
  // subtracting a guessed header/footer. This keeps the viewport sensible when
  // prompts or notices add rows below the list/detail view.
  const scrollSlotRef = useRef<DOMElement | null>(null);
  const [scrollHeight, setScrollHeight] = useState(Math.max(2, availableRows - 8));
  const filtered = filterResources(items, searchQuery);
  const plural = adapter.itemLabelPlural ?? `${adapter.itemLabel ?? "resource"}s`;
  const emptyMessage = !adapter.itemLabel ? emptyText ?? "No resources found."
    : searchQuery ? `No ${plural} match "${searchQuery}" · ${keyHint("escape", "to clear")}`
    : emptyText ?? joinHints([`No ${plural} yet`, !searching && adapter.create && keyHint("n", "Create")]);
  const actionApplies = (a: ResourceAction, target: ResourceItem | undefined) => !a.when || (target !== undefined && a.when(target));
  const actionHint = (a: ResourceAction) => a.hint ?? keyHint(a.key, a.label);
  const inspectLabel = keyHint(["enter", "i"], adapter.inspectLabel ?? "Inspect");
  const searchHint = keyHint("s", "Search");
  const refreshHint = keyHint("r", "Refresh");
  const backHint = keyHint(["b", "escape"], "Back");
  const fields = adapter.fields ?? [];
  const field = fields[fieldIndex];
  const form = view === "create" || view === "edit";
  const removeLabel = adapter.removeLabel ?? "Delete";
  const detailTarget = detail && detail.id ? detail : undefined;
  const detailCanRemove = Boolean(adapter.remove && detailTarget && detailTarget.removable !== false);
  const detailActions = actions.filter((a) => a.inDetail && actionApplies(a, detailTarget));
  // The footer depends on the selected item, whose page depends on the footer's height; the
  // widest footer (every action) sizes the page so paging stays stable while moving.
  const listHints = (target: ResourceItem | undefined, all: boolean) => [
    keyHint(["up", "down"], "Navigate"), keyHint(["left", "right"], "Page"), inspectLabel, searchHint, refreshHint,
    adapter.create && keyHint("n", "Create"), adapter.update && (all || target) && keyHint("e", "Edit"),
    adapter.setEnabled && (all || target?.enabled !== undefined) && keyHint("t", "Enable/disable"),
    adapter.remove && (all || (target && target.removable !== false)) && keyHint("d", removeLabel),
    ...actions.filter((a) => all || actionApplies(a, target)).map(actionHint), keyHint("escape", "Exit/clear"),
  ].filter((label): label is string => typeof label === "string" && label !== "");
  /** Rows a footer line wraps to at the terminal width (the layout budgets one). */
  const wrappedRows = (text: string) => Math.max(1, wrapText(text, columns, "wrap").split("\n").length);
  const listHintExtraRows = wrappedRows(listHints(undefined, true).join(HINT_SEPARATOR)) - 1;
  /** Leading part of `text` that fits `width` terminal cells, cut between graphemes. */
  const firstRow = (text: string, width: number) => wrapText(text, width, "hard").split("\n", 1)[0]!;
  const pageSize = Math.max(1, Math.floor((availableRows - 8 - listHintExtraRows) / 2));
  const { selected, page, pages } = resourcePage(index, filtered.length, pageSize);
  const item = filtered[selected];
  const canRemove = Boolean(adapter.remove && item && item.removable !== false);
  const removeConfirmation = (target: ResourceItem) => ({
    label: removeLabel,
    text: adapter.removeConfirm ?? "This cannot be undone.",
    run: () => adapter.remove!(target.id),
    doneLabel: `${adapter.removedLabel ?? "Deleted"}.`,
  });
  const actionConfirmation = (action: ResourceAction, target: ResourceItem | undefined) => ({
    label: action.label,
    text: action.confirm!,
    // Confirmed actions are operations; a returned report view is not shown from the confirm step.
    run: async () => {
      const result = await action.run(target);
      return typeof result === "string" ? result : undefined;
    },
    doneLabel: `${action.label} done.`,
  });
  const canToggle = Boolean(adapter.setEnabled && item?.enabled !== undefined);
  const hints = form ? [keyHint(["tab", "up", "down"], "Field"), keyHint("enter", "Save"), keyHint("escape", "Cancel")] : view === "detail" ? [
    keyHint(["up", "down"], "Scroll"), keyHint(["pageup", "pagedown"], "Page"), backHint, detailCanRemove && keyHint("d", removeLabel),
    ...detailActions.map(actionHint),
  ].filter((label): label is string => typeof label === "string" && label !== "") : view === "delete" ? [keyHint("y", pendingConfirm?.label ?? removeLabel), keyHint(["n", "escape"], "Cancel")] : listHints(item, false);
  const hintExtraRows = wrappedRows(hints.join(HINT_SEPARATOR)) - 1;
  // Capped viewport keeps the controls line on screen.
  const detailLines = prompt && promptDetails ? promptDetails.lines : undefined;
  const promptContentRows = detailLines
    ? detailLines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / columns)), 0)
    : 0;
  // Split remaining height between detail scroll (above) and controls line (below).
  const promptRows = detailLines ? Math.min(promptContentRows, Math.max(3, Math.floor((availableRows - 7) / 2))) : 0;
  const promptViewportRows = Math.max(0, Math.min(promptRows, scrollHeight - 2));
  const promptPageScroll = Math.max(1, promptViewportRows - 1);
  const promptOverflows = promptContentRows > promptRows;
  const promptExtraRows = promptRows + (promptOverflows ? 1 : 0);
  const detailContentRows = view === "detail" && detail?.detail
    ? wrapText(detail.detail, columns, "wrap").split("\n").length
    : 1;
  useEffect(() => {
    const availableContent = Math.max(2, availableRows - 7 - promptExtraRows - (view === "list" ? hintExtraRows : 0) - (copyNotice ? 1 : 0));
    const measuredHeight = measureElement(scrollSlotRef.current).height;
    const nextHeight = view === "detail"
      ? Math.max(2, Math.min(detailContentRows, availableContent))
      : Math.max(2, Math.min(measuredHeight || availableContent, availableContent));
    setScrollHeight((current) => current === nextHeight ? current : nextHeight);
  }, [availableRows, promptExtraRows, copyNotice, view, detailContentRows, columns, hintExtraRows, busy, status, searching, items.length]);
  useEffect(() => { setPromptOffset(Number.POSITIVE_INFINITY); }, [prompt]);
  // Latest render state for the refresh timer, which outlives individual renders.
  const live = useRef({ view, detail, itemId: item?.id, searchQuery, detailFromGet: false });
  live.current = { ...live.current, view, detail, itemId: item?.id, searchQuery };

  const reload = async () => {
    const loaded = await adapter.list();
    if (!mounted.current) return;
    const { itemId, searchQuery: query } = live.current;
    const visible = filterResources(loaded, query);
    const at = itemId === undefined ? -1 : visible.findIndex((entry) => entry.id === itemId);
    setItems(loaded);
    setIndex((i) => at >= 0 ? at : Math.min(i, Math.max(0, visible.length - 1)));
  };
  const run = async (operation: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setStatus("");
    try { await operation(); }
    catch (error) { if (mounted.current) setStatus(error instanceof Error ? error.message : String(error)); }
    finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  };
  useEffect(() => {
    mounted.current = true;
    void run(reload);
    return () => { mounted.current = false; };
  }, [adapter]);
  useEffect(() => {
    if (!refreshIntervalMs || refreshIntervalMs <= 0) return;
    let refreshing = false;
    const timer = setInterval(() => {
      const state = live.current;
      // Never race a user operation, a form or a pending confirmation.
      if (refreshing || busyRef.current || (state.view !== "list" && state.view !== "detail")) return;
      refreshing = true;
      void (async () => {
        try {
          const loaded = await adapter.list();
          if (!mounted.current) return;
          setItems(loaded);
          // Keep the same item selected even when new items are inserted above it.
          const at = state.itemId === undefined ? -1 : filterResources(loaded, state.searchQuery).findIndex((entry) => entry.id === state.itemId);
          setIndex((i) => at >= 0 ? at : Math.min(i, Math.max(0, loaded.length - 1)));
          if (state.view === "detail" && state.detailFromGet && state.detail?.id) {
            const fresh = await adapter.get(state.detail.id);
            // Only replace the detail that is still open; a vanished item keeps its last snapshot.
            if (fresh && mounted.current && live.current.view === "detail" && live.current.detail?.id === fresh.id) setDetail(fresh);
          }
        } catch { /* transient refresh failures keep the last snapshot */ }
        finally { refreshing = false; }
      })();
    }, refreshIntervalMs);
    return () => clearInterval(timer);
  }, [adapter, refreshIntervalMs]);
  useEffect(() => {
    const unsubscribe = subscribeClipboardCopy((notice) => {
      setCopyNotice(notice);
      if (copyNoticeTimer.current) clearTimeout(copyNoticeTimer.current);
      copyNoticeTimer.current = setTimeout(() => setCopyNotice(null), 2000);
    });
    return () => {
      unsubscribe();
      if (copyNoticeTimer.current) clearTimeout(copyNoticeTimer.current);
    };
  }, []);
  useEffect(() => {
    const resize = () => setTerminalSize({ rows: stdout.rows || 24, columns: Math.max(1, stdout.columns || 80) });
    stdout.on("resize", resize);
    return () => { stdout.off("resize", resize); };
  }, [stdout]);
  useEffect(() => {
    onBusyChange?.(busy || searching || view !== "list");
    return () => onBusyChange?.(false);
  }, [busy, searching, view, onBusyChange]);

  const append = (text: string) => {
    if (field) setValues((v) => ({ ...v, [field.name]: (v[field.name] ?? "") + text }));
  };
  usePaste((text) => {
    if (busyRef.current) return;
    if (form) append(text);
    else if (view === "list" && handleSearchPaste(text)) setIndex(0);
  });
  const inspect = () => {
    if (busyRef.current || !item) return;
    void run(async () => {
      const loaded = await adapter.get(item.id);
      if (!loaded) { await reload(); throw new Error("Resource no longer exists."); }
      live.current.detailFromGet = true;
      setDetail(loaded); setScrollOffset(Number.POSITIVE_INFINITY); setView("detail");
    });
  };
  const back = () => {
    if (busyRef.current) return;
    setScrollOffset(Number.POSITIVE_INFINITY);
    setView("list");
  };
  const runListAction = (action: ResourceAction) => {
    if (busyRef.current) return;
    const target = action.listWide ? undefined : item;
    if (action.confirm && (target || action.listWide)) { confirmOrigin.current = { view: "list", scrollOffset }; setDetail(target); setPendingConfirm(actionConfirmation(action, target)); setView("delete"); }
    else void run(async () => {
      const result = await action.run(target);
      if (result && typeof result === "object" && mounted.current) {
        // A report, not the item itself: never offer delete/stop on it, and never refresh it.
        live.current.detailFromGet = false;
        setDetail({ ...(item ?? { id: "", title: "", description: "" }), detail: result.detail, removable: false, stoppable: false, abandonable: false });
        setScrollOffset(Number.POSITIVE_INFINITY);
        setView("detail");
      } else if (typeof result === "string" && mounted.current) {
        await reload();
        setStatus(result);
      }
    });
  };
  useInput((input, key) => {
    if (detailLines && busyRef.current) {
      if (key.upArrow) promptScroll.current?.scrollBy(1);
      else if (key.downArrow) promptScroll.current?.scrollBy(-1);
      else if (key.pageUp) promptScroll.current?.scrollBy(promptPageScroll);
      else if (key.pageDown) promptScroll.current?.scrollBy(-promptPageScroll);
      return;
    }
    if (busyRef.current) return;
    if (view === "delete") {
      if (key.escape || input.toLowerCase() === "n") { setScrollOffset(confirmOrigin.current.scrollOffset); setView(confirmOrigin.current.view); return; }
      if (input.toLowerCase() === "y" && pendingConfirm) void run(async () => {
        const result = await pendingConfirm.run();
        await reload();
        setView("list");
        setStatus(typeof result === "string" ? result : pendingConfirm.doneLabel);
      });
      return;
    }
    if (form) {
      if (key.escape) { setView("list"); setStatus(""); return; }
      if (key.upArrow || (key.tab && key.shift)) { setFieldIndex((i) => (i + fields.length - 1) % fields.length); return; }
      if (key.tab || key.downArrow) { setFieldIndex((i) => (i + 1) % fields.length); return; }
      if (key.return) {
        void run(async () => {
          for (const f of fields) {
            if (f.required && !values[f.name]?.trim()) throw new Error(`${f.label} is required.`);
            if (f.options && !f.options.includes(values[f.name]!)) throw new Error(`${f.label}: choose ${f.options.join(", ")}.`);
          }
          const result = view === "create" ? await adapter.create!(values) : await adapter.update!(detail!.id, values);
          await reload();
          setView("list");
          setStatus(typeof result === "string" ? result : `Saved. ${adapter.notice ?? ""}`);
        });
      } else if ((key.backspace || key.delete) && field) setValues((v) => ({ ...v, [field.name]: dropLastGrapheme(v[field.name] ?? "") }));
      else if (input && !key.ctrl && !key.meta) append(input);
      return;
    }
    if (view === "detail") {
      // Only the main detail section scrolls here. The prompt section (detailLines) is scrolled
      // by the busy branch above, so arrows and Page Up/Down both move the same section in each mode.
      if (key.escape || input === "b") back();
      else if (key.upArrow) scroll.current?.scrollBy(1);
      else if (key.downArrow) scroll.current?.scrollBy(-1);
      else if (key.pageUp) scroll.current?.scrollBy(Math.max(1, scrollHeight - 1));
      else if (key.pageDown) scroll.current?.scrollBy(-Math.max(1, scrollHeight - 1));
      else if (input === "d" && detailCanRemove && detailTarget) { confirmOrigin.current = { view: "detail", scrollOffset }; setPendingConfirm(removeConfirmation(detailTarget)); setView("delete"); }
      else {
        const action = detailActions.find((a) => a.key === input);
        if (action && detailTarget && action.confirm) { confirmOrigin.current = { view: "detail", scrollOffset }; setPendingConfirm(actionConfirmation(action, detailTarget)); setView("delete"); }
        else if (action && detailTarget) void run(async () => {
          const result = await action.run(detailTarget);
          if (typeof result === "string" && mounted.current) {
            await reload();
            setView("list");
            setStatus(result);
          }
        });
      }
      return;
    }
    if (handleSearchKey(input, key)) { setIndex(0); return; }
    if (key.escape) { onExit(); return; }
    if (key.upArrow) setIndex(Math.max(0, selected - 1));
    else if (key.downArrow) setIndex(Math.min(Math.max(0, filtered.length - 1), selected + 1));
    else if (key.leftArrow) setIndex(Math.max(0, (page - 1) * pageSize));
    else if (key.rightArrow) setIndex(Math.min(Math.max(0, filtered.length - 1), (page + 1) * pageSize));
    else if (key.home) setIndex(0);
    else if (key.end) setIndex(Math.max(0, filtered.length - 1));
    else if (key.return || input === "i") inspect();
    else if (input === "r") void run(reload);
    else if (input === "t" && canToggle) void run(async () => {
      await adapter.setEnabled!(item!.id, !item!.enabled); await reload(); setStatus(adapter.notice ?? "Updated.");
    });
    else if (input === "d" && canRemove && item) { confirmOrigin.current = { view: "list", scrollOffset }; setDetail(item); setPendingConfirm(removeConfirmation(item)); setView("delete"); }
    else if (input === "n" && adapter.create) { setValues({}); setFieldIndex(0); setView("create"); setStatus(""); }
    else if (input === "e" && adapter.update && item) { setDetail(item); setValues(item.values ?? {}); setFieldIndex(0); setView("edit"); setStatus(""); }
    else {
      const action = actions.find((a) => (a.key === input || (a.key === "Tab" && key.tab)) && actionApplies(a, item));
      if (action) runListAction(action);
    }
  });

  usePointerMotion(!busy && !searching && view !== "delete");

  // Selection and navigation are safe to expose on click. Actions that mutate
  // resources and confirmation responses keep their existing explicit shortcuts.
  const tabAction = actions.find((a) => a.key === "Tab" && !a.confirm && actionApplies(a, item));
  const footerClick = (label: string): (() => void) | undefined => {
    if (busy || searching) return;
    if (view === "detail" && label === backHint) return back;
    if (view !== "list") return;
    if (label === inspectLabel && item) return inspect;
    if (label === searchHint) return () => {
      if (busyRef.current) return;
      startSearch();
      setIndex(0);
    };
    if (label === refreshHint) return () => { void run(reload); };
    if (tabAction && label === actionHint(tabAction)) return () => runListAction(tabAction);
  };

  return <Box flexDirection="column" height={availableRows} onWheel={wheelSelect((delta) => {
    if (!busyRef.current && view === "list" && !searching) setIndex((i) => stepIndex(i, delta, filtered.length));
  })}>
    <Text bold color="cyan">{adapter.title} · {view === "list" ? "List" : view === "detail" ? "Inspect" : view}</Text>
    {view === "list" && <SearchBar query={searchQuery} searching={searching} resultCount={filtered.length} itemLabel={adapter.itemLabel ?? "resource"} itemLabelPlural={plural} />}
    <Box ref={scrollSlotRef} flexGrow={view === "detail" ? 0 : 1} flexShrink={1} flexDirection="column">
      <ScrollBox key={view} height={Math.max(2, Math.min(scrollHeight, view === "detail" ? detailContentRows : scrollHeight))} controls={scroll} scrollOffset={scrollOffset} onScrollChange={(offset) => {
        // A fresh viewport first measures zero rows. Keep the top sentinel until
        // its content is measured instead of pinning the new detail to the bottom.
        if (Number.isFinite(scrollOffset) || offset > 0) setScrollOffset(offset);
      }}>
        {view === "list" && (filtered.length ? filtered.slice(page * pageSize, (page + 1) * pageSize).map((entry, i) => <Box key={entry.id} flexDirection="column" alignItems="flex-start"
          onMouseMove={busy || searching ? undefined : pointerSelect(() => { if (!busyRef.current) setIndex(page * pageSize + i); })}>
          <Text onClick={busy || searching ? undefined : () => { if (!busyRef.current) setIndex(page * pageSize + i); }} color={page * pageSize + i === selected ? "cyan" : undefined} inverse={page * pageSize + i === selected}>{page * pageSize + i === selected ? "→ " : "  "}{entry.title}{entry.enabled === undefined ? "" : entry.enabled ? " [enabled]" : " [disabled]"}</Text>
          <Text dimColor>  {firstRow(entry.description.replace(/\s+/g, " "), Math.max(20, columns - 6))}</Text>
        </Box>) : <Text dimColor>{emptyMessage}</Text>)}
        {view === "detail" && <Text>{detail?.detail}</Text>}
        {view === "delete" && <Text color="yellow">{pendingConfirm?.label}{detail ? ` "${detail.title}"` : ""}? {pendingConfirm?.text} {joinHints([keyHint("y", "Confirm"), keyHint(["n", "escape"], "Cancel")])}</Text>}
        {form && fields.map((f, i) => <Box key={f.name} flexDirection="column" alignItems="flex-start">
          <Text onMouseMove={busy ? undefined : pointerSelect(() => { if (!busyRef.current) setFieldIndex(i); })} onClick={busy ? undefined : () => { if (!busyRef.current) setFieldIndex(i); }} color={i === fieldIndex ? "cyan" : undefined} inverse={i === fieldIndex}>{i === fieldIndex ? "→ " : "  "}{f.label}{f.options ? ` (${f.options.join(" / ")})` : ""}: {values[f.name] ?? ""}{i === fieldIndex ? "█" : ""}</Text>
        </Box>)}
      </ScrollBox>
    </Box>
    {detailLines && <ScrollBox height={promptViewportRows} controls={promptScroll} scrollOffset={promptOffset} onScrollChange={(offset) => {
      if (Number.isFinite(promptOffset) || offset > 0) setPromptOffset(offset);
    }}>
      {detailLines.map((line, i) => <Text key={i} color="yellow">{line}</Text>)}
    </ScrollBox>}
    {detailLines && promptOverflows && <Text dimColor>{keyHint(["up", "down", "pageup", "pagedown"], "Scroll details")}</Text>}
    {prompt ? <Text color="yellow" wrap={detailLines ? "wrap" : "truncate-end"}>{detailLines ? promptDetails!.controls : prompt}</Text> : busy && <Text color="yellow">Working…</Text>}
    {status && <Text color="yellow">{status}</Text>}
    {view === "list" && <Text dimColor>Page {page + 1}/{pages}{adapter.notice ? ` · ${adapter.notice}` : ""}</Text>}
    {copyNotice && <Text color={copyNotice === "Copied to clipboard" ? "green" : "cyan"}>{copyNotice === "Copied to clipboard" ? "✓ " : ""}{copyNotice}</Text>}
    <Box flexWrap="wrap">
      {hints.map((label, i) => {
        const onClick = footerClick(label);
        return <React.Fragment key={i}>
          {i > 0 && <Text dimColor>{HINT_SEPARATOR}</Text>}
          <HoverText dimColor onClick={onClick}>{label}</HoverText>
        </React.Fragment>;
      })}
    </Box>
  </Box>;
}
