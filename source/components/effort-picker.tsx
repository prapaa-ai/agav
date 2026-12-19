import React, { useRef, useState } from "react";
import { Box, Text, useInput } from "../ink/index.js";
import { HoverText, pointerSelect, usePointerMotion } from "./hover-text.js";
import { HINT_SEPARATOR, keyHint } from "../utils/key-labels.js";
import { EFFORT_LEVELS, type EffortLevel } from "../config/config.js";
import { getTheme } from "../config/theme.js";
import { EFFORT_HELP } from "../commands/effort.js";
import { wheelSelect } from "./wheel-select.js";

interface Props {
  current: EffortLevel;
  onDone: (effort?: EffortLevel) => void;
}

const NAME_WIDTH = Math.max(...EFFORT_LEVELS.map((level) => level.length));

/** One row per level so the picker fits short terminals. A row click applies the level. */
export function EffortPicker({ current, onDone }: Props) {
  usePointerMotion();
  const theme = getTheme();
  const [selected, setSelected] = useState(() => Math.max(0, EFFORT_LEVELS.indexOf(current)));
  const selectedRef = useRef(selected);
  const finished = useRef(false);
  const finish = (effort?: EffortLevel) => {
    if (finished.current) return;
    finished.current = true;
    onDone(effort);
  };

  const highlight = (index: number) => {
    if (finished.current) return;
    // A terminal read can carry a move and an Enter before React repaints.
    selectedRef.current = index;
    setSelected(index);
  };
  const move = (delta: number) => highlight((selectedRef.current + delta + EFFORT_LEVELS.length) % EFFORT_LEVELS.length);
  const apply = (index = selectedRef.current) => finish(EFFORT_LEVELS[index]!);
  const cancel = () => finish();

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) cancel();
    else if (key.upArrow || key.downArrow) move(key.upArrow ? -1 : 1);
    else if (key.return) apply();
  });

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.bannerColor} paddingX={1}>
      <Text bold color={theme.bannerColor}>Reasoning effort</Text>
      <Box flexDirection="column" marginTop={1} onWheel={wheelSelect(move)}>
        {EFFORT_LEVELS.map((level, index) => {
          const active = index === selected;
          return (
            <Box key={level} onMouseMove={pointerSelect(() => { if (!active) highlight(index); })} onClick={() => apply(index)}>
              <Box width={NAME_WIDTH + 4} flexShrink={0}>
                <Text bold={active} inverse={active} color={active ? theme.promptColor : undefined}>{active ? "❯ " : "  "}{level}</Text>
              </Box>
              <Text><Text dimColor>{EFFORT_HELP[level]}</Text>{level === current ? " · current" : ""}</Text>
            </Box>
          );
        })}
      </Box>
      <Box marginTop={1} flexWrap="wrap">
        <Text dimColor>{keyHint(["up", "down"], "Navigate") + HINT_SEPARATOR}</Text>
        <HoverText onClick={() => apply()}>{keyHint("enter", "Apply")}</HoverText>
        <Text dimColor>{HINT_SEPARATOR}</Text>
        <HoverText onClick={cancel}>{keyHint("escape", "Cancel")}</HoverText>
      </Box>
    </Box>
  );
}
