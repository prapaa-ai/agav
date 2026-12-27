import React from "react";
import { Box, Text } from "../ink/index.js";
import type { Plan } from "../agent/planner.js";
import { terminalRelativePaths } from "../utils/display-path.js";

interface Props {
  plan: Plan;
  closeKey: string;
}

const BAR_LENGTH = 20;

const STEP_ICON: Record<Plan["steps"][number]["status"], string> = {
  done: "✓",
  in_progress: "◉",
  failed: "✗",
  pending: "○",
};

const STEP_COLOR: Record<Plan["steps"][number]["status"], string | undefined> = {
  done: "green",
  in_progress: "cyan",
  failed: "red",
  pending: undefined,
};

function planProgress(plan: Plan) {
  const done = plan.steps.filter((step) => step.status === "done").length;
  const failed = plan.steps.filter((step) => step.status === "failed").length;
  return { done, failed, finished: done + failed, total: plan.steps.length };
}

export function PlanSummary({ plan }: { plan: Plan }) {
  const { done, failed, finished, total } = planProgress(plan);
  if (done === total) return <Text color="green">{`  ✓ All ${total} steps complete`}</Text>;
  if (finished === total) {
    return <Text color="red">{`  ✗ Finished: ${done} done, ${failed} failed`}</Text>;
  }
  return (
    <Text>
      <Text dimColor>{`  ${done}/${total} complete`}</Text>
      {failed > 0 && <Text color="red">{` · ${failed} failed`}</Text>}
    </Text>
  );
}

/**
 * The full plan — descriptions and verify commands included — so the steps can
 * be read without leaving the session for `.agav/plans`. Purely a view over the
 * plan already in state: it never touches disk and never interacts with the
 * agent loop, so opening it mid-run cannot disturb the run.
 */
export default function PlanDetailPanel({ plan, closeKey }: Props) {
  const { done, failed, finished, total } = planProgress(plan);
  let counts = `${done}/${total}`;
  if (failed > 0) {
    const breakdown = `${done} done, ${failed} failed`;
    counts = finished < total ? `${finished}/${total}: ${breakdown}` : breakdown;
  }
  const filled = total === 0 ? 0 : Math.round((finished / total) * BAR_LENGTH);
  const pct = total === 0 ? 0 : Math.round((finished / total) * 100);

  return (
    <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1} marginBottom={1}>
      <Text bold dimColor>Plan Details <Text>({closeKey} to close)</Text></Text>
      <Text bold>{terminalRelativePaths(plan.goal)}</Text>
      <Text dimColor>
        {`[${"█".repeat(filled)}${"░".repeat(BAR_LENGTH - filled)}] ${pct}% (${counts})`}
      </Text>

      {plan.steps.map((step) => {
        // The cursor only means anything while there is outstanding work;
        // `currentStep` is -1 once every step has been closed out.
        const isCurrent = plan.currentStep >= 0 && plan.steps[plan.currentStep]?.id === step.id;
        return (
          <Box key={step.id} flexDirection="column" marginTop={1}>
            <Text color={STEP_COLOR[step.status]} bold={isCurrent}>
              {`${STEP_ICON[step.status]} Step ${step.id}: ${terminalRelativePaths(step.title)}`}
              {isCurrent ? "  ← current" : ""}
            </Text>
            {step.description && (
              <Text dimColor>{`    ${terminalRelativePaths(step.description)}`}</Text>
            )}
            {step.verifyCommand && (
              <Text dimColor>{`    verify: ${terminalRelativePaths(step.verifyCommand)}`}</Text>
            )}
          </Box>
        );
      })}
    </Box>
  );
}
