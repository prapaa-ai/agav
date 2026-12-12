import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, measureElement, useInput, useStdout, type DOMElement, type MouseEventData } from "../ink/index.js";
import { pointerSelect, usePointerMotion } from "./hover-text.js";
import { wheelSelect } from "./wheel-select.js";
import { formatKeyChoices, joinHints, keyHint } from "../utils/key-labels.js";
import { getTheme } from "../config/theme.js";
import { buildStatusBarText, type StatusBarSegments } from "./status-bar.js";
import {
  defaultStatusBarLayout,
  isDefaultStatusBarLayout,
  isStatusBarItemEnabled,
  normalizeStatusBarLayout,
  statusBarItemMeta,
  type StatusBarLayout,
} from "../config/status-bar-layout.js";

export interface CustomizeTUIProps {
  /** The current persisted footer layout (normalized on entry). */
  initialLayout?: StatusBarLayout;
  /** Formatted footer segment text for a faithful live preview. */
  preview: StatusBarSegments;
  /** Called on every edit so the real footer updates live. */
  onChange: (layout: StatusBarLayout) => void;
  /** Called when the user closes the customization UI, with the final layout. */
  onExit: (layout: StatusBarLayout) => void;
}

/** Which screen of the customization flow is showing. */
type Screen = "hub" | "statusBar";

/** Customization areas listed on the hub. Add entries here as new areas ship. */
const AREAS: { id: Screen; label: string; description: string }[] = [
  { id: "statusBar", label: "Status bar", description: "Choose which footer items show and their order" },
];

/**
 * The `/customize` overlay. A small hub routes to per-area editors; the only
 * area today is the status bar. Each editor applies changes live (via onChange)
 * and persists on exit, so the footer reflects edits immediately.
 */
export function CustomizeTUI({ initialLayout, preview, onChange, onExit }: CustomizeTUIProps) {
  usePointerMotion();
  const [screen, setScreen] = useState<Screen>("hub");
  // Hold the latest layout so closing from the hub persists edits made in an
  // editor the user then backed out of.
  const [layout, setLayout] = useState<StatusBarLayout>(() =>
    normalizeStatusBarLayout(initialLayout ?? defaultStatusBarLayout()),
  );
  const handleChange = (next: StatusBarLayout) => { setLayout(next); onChange(next); };

  if (screen === "statusBar") {
    return (
      <StatusBarEditor
        initialLayout={layout}
        preview={preview}
        onChange={handleChange}
        onBack={() => setScreen("hub")}
        onExit={onExit}
      />
    );
  }

  return <CustomizeHub onOpen={setScreen} onExit={() => onExit(layout)} />;
}

function CustomizeHub({ onOpen, onExit }: { onOpen: (screen: Screen) => void; onExit: () => void }) {
  const theme = getTheme();
  const [selected, setSelected] = useState(0);

  const openArea = (index: number) => onOpen(AREAS[index]!.id);
  const stepSelection = (delta: number) => setSelected((i) => (i + delta + AREAS.length) % AREAS.length);

  useInput((_input, key) => {
    if (key.escape) { onExit(); return; }
    if (key.upArrow) { stepSelection(-1); return; }
    if (key.downArrow) { stepSelection(1); return; }
    if (key.return) { openArea(selected); return; }
  });

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.bannerColor} paddingX={1}>
      <Text bold color={theme.bannerColor}>Customize Agav</Text>
      <Box marginTop={1} flexDirection="column" onWheel={wheelSelect(stepSelection)}>
        {AREAS.map((area, index) => {
          const active = index === selected;
          return (
            <Box key={area.id} onMouseMove={pointerSelect(() => setSelected(index))}>
              <Text color={active ? theme.promptColor : undefined}>{active ? "❯ " : "  "}</Text>
              <Text bold={active} color={active ? "cyan" : undefined} inverse={active} onClick={(event) => {
                if (event.button !== 0 || event.ctrl || event.alt || event.shift) return;
                event.stopPropagation?.();
                openArea(index);
              }}>{area.label}</Text>
              <Text dimColor>{"  — "}{area.description}</Text>
            </Box>
          );
        })}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>{joinHints([keyHint(["up", "down"], "Navigate"), keyHint("enter", "Open"), keyHint("escape", "Close")])}</Text>
      </Box>
    </Box>
  );
}

function StatusBarEditor({
  initialLayout,
  preview,
  onChange,
  onBack,
  onExit,
}: {
  initialLayout?: StatusBarLayout;
  preview: StatusBarSegments;
  onChange: (layout: StatusBarLayout) => void;
  onBack: () => void;
  onExit: (layout: StatusBarLayout) => void;
}) {
  const theme = getTheme();
  const [layout, setLayout] = useState<StatusBarLayout>(() =>
    normalizeStatusBarLayout(initialLayout ?? defaultStatusBarLayout()),
  );
  const [selected, setSelected] = useState(0);
  const { stdout } = useStdout();
  const [{ rows }, setSize] = useState(() => ({ rows: stdout.rows || 24, columns: stdout.columns || 80 }));
  const viewportRef = useRef<DOMElement | null>(null);
  const rowRefs = useRef<(DOMElement | null)[]>([]);
  const [scroll, setScroll] = useState({ top: 0, above: 0, below: 0 });

  useEffect(() => {
    const resize = () => setSize({ rows: stdout.rows || 24, columns: stdout.columns || 80 });
    stdout.on("resize", resize);
    return () => { stdout.off("resize", resize); };
  }, [stdout]);

  // Yoga has laid the frame out by now, so the heights are real: scroll the
  // rows that did not fit until the selected one is inside the viewport.
  useEffect(() => {
    const viewport = measureElement(viewportRef.current).height;
    let total = 0;
    const edges = layout.map((_, index) => {
      const rowTop = total;
      total += measureElement(rowRefs.current[index] ?? null).height;
      return [rowTop, total] as const;
    });
    const [selectedTop, selectedBottom] = edges[selected] ?? [0, 0];
    const top = Math.max(0, Math.min(selectedTop, Math.max(scroll.top, selectedBottom - viewport), total - viewport));
    const above = edges.filter(([rowTop]) => rowTop < top).length;
    const below = edges.filter(([, rowBottom]) => rowBottom > top + viewport).length;
    if (top !== scroll.top || above !== scroll.above || below !== scroll.below) setScroll({ top, above, below });
  });

  const checkboxPress = useRef<{ x: number; y: number; id: string } | null>(null);
  const stepSelection = (delta: number) => setSelected((i) => (i + delta + layout.length) % layout.length);

  // Apply a mutation, keeping the cursor on the same item and pushing the new
  // layout to the live footer.
  const apply = (next: StatusBarLayout, keepIndex = selected) => {
    setLayout(next);
    setSelected(Math.max(0, Math.min(keepIndex, next.length - 1)));
    onChange(next);
  };

  const toggle = (index: number) => {
    apply(layout.map((item, i) => (i === index ? { ...item, enabled: !item.enabled } : item)), index);
  };

  // Tips renders on its own line, so it is a fixed row: it never moves, and
  // inline segments swap with the nearest inline neighbour, skipping over it.
  const move = (index: number, delta: number) => {
    if (layout[index]!.id === "hint") return;
    let target = index + delta;
    while (target >= 0 && target < layout.length && layout[target]!.id === "hint") target += delta;
    if (target < 0 || target >= layout.length) return;
    const next = [...layout];
    [next[index], next[target]] = [next[target]!, next[index]!];
    apply(next, target);
  };

  const restoreDefaults = () => apply(defaultStatusBarLayout(), 0);

  const isDefault = useMemo(() => isDefaultStatusBarLayout(layout), [layout]);

  useInput((input, key) => {
    if (key.escape) { onBack(); return; }
    if (key.return) { onExit(layout); return; }
    if (key.upArrow && key.shift) { move(selected, -1); return; }
    if (key.downArrow && key.shift) { move(selected, 1); return; }
    if (key.upArrow) { stepSelection(-1); return; }
    if (key.downArrow) { stepSelection(1); return; }
    if (input === " ") { toggle(selected); return; }
    if (input === "[") { move(selected, -1); return; }
    if (input === "]") { move(selected, 1); return; }
    if (input === "r" || input === "R") { restoreDefaults(); return; }
  });

  const previewText = buildStatusBarText(preview, layout);
  const hintEnabled = isStatusBarItemEnabled(layout, "hint");
  const hintPreview = preview.hint || "Tips appear here";

  // The app leaves the terminal's last row free. Under that cap the list gives
  // way first (its flexShrink dwarfs the preview's), down to one row, then the
  // preview. The title, the gap rows and the controls keep their height.
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.bannerColor} paddingX={1} maxHeight={Math.max(1, rows - 1)} overflowY="hidden">
      <Box flexShrink={0}>
        <Text bold color={theme.bannerColor}>
          Customize · Status bar{isDefault ? "" : " (modified)"}
        </Text>
      </Box>

      <Box marginTop={1} flexDirection="column" overflowY="hidden">
        <Box flexDirection="column" flexShrink={0}>
          <Text dimColor>Preview</Text>
          <Text dimColor>{previewText || (hintEnabled ? "" : "(all items hidden)")}</Text>
          {hintEnabled && <Text dimColor italic>{"💡 "}{hintPreview}</Text>}
        </Box>
      </Box>

      <Box height={1} flexShrink={0}>
        {scroll.above > 0 && <Text dimColor>  ↑ {scroll.above} more</Text>}
      </Box>
      <Box ref={viewportRef} flexDirection="column" flexShrink={1000} minHeight={1} overflowY="hidden" onWheel={wheelSelect((delta) => {
        checkboxPress.current = null;
        stepSelection(delta);
      })}>
        {layout.map((item, index) => {
          const meta = statusBarItemMeta(item.id);
          const active = index === selected;
          const select = (event: MouseEventData) => {
            if (event.button !== 0 || event.ctrl || event.alt || event.shift) return;
            event.stopPropagation?.();
            setSelected(index);
          };
          return (
            <Box key={item.id} ref={(node) => { rowRefs.current[index] = node; }} flexShrink={0} marginTop={index === 0 ? -scroll.top : 0} onMouseMove={pointerSelect(() => { checkboxPress.current = null; setSelected(index); })}>
              <Text color={active ? theme.promptColor : undefined}>{active ? "❯ " : "  "}</Text>
              <Text color={item.enabled ? theme.promptColor : undefined} dimColor={!item.enabled}
                onMouseDown={({ x, y }) => {
                  // Observe the press without claiming it: a drag should still select text.
                  checkboxPress.current = { x, y, id: item.id };
                }}
                onClick={(event) => {
                  const press = checkboxPress.current;
                  checkboxPress.current = null;
                  if (event.button !== 0 || event.ctrl || event.alt || event.shift || press?.id !== item.id || press.x !== event.x || press.y !== event.y) return;
                  event.stopPropagation?.();
                  toggle(index);
                }}
              >
                {item.enabled ? "[x] " : "[ ] "}
              </Text>
              <Text bold={active} color={active ? "cyan" : undefined} inverse={active} dimColor={!active && !item.enabled} onClick={select}>{meta.label}</Text>
              <Text dimColor>{"  — "}{meta.description}</Text>
            </Box>
          );
        })}
        {/* Stands in for the rows shifted out above: the viewport is sized from the whole list. */}
        <Box height={scroll.top} flexShrink={0} />
      </Box>
      <Box height={1} flexShrink={0}>
        {scroll.below > 0 && <Text dimColor>  ↓ {scroll.below} more</Text>}
      </Box>

      <Box flexDirection="column" flexShrink={0}>
        <Text dimColor>{joinHints([keyHint(["up", "down"], "Navigate"), keyHint("space", "Show/Hide"), `${formatKeyChoices(["[", "]"])} or ${keyHint(["shift+up", "shift+down"], "Move")}`])}</Text>
        <Text dimColor>{joinHints([keyHint("r", "Restore defaults"), keyHint("enter", "Save & close"), keyHint("escape", "Back")])}</Text>
      </Box>
    </Box>
  );
}
