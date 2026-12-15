import type { ConfirmResult } from "./loop.js";
import type { DiffLine } from "../utils/diff.js";
import type { PermissionMode } from "../config/config.js";
import { isMutatingFetchCall } from "../utils/http-method.js";

export interface QueuedConfirmation {
  toolName: string;
  input: Record<string, unknown>;
  diffLines?: DiffLine[];
  mcpServerName?: string;
  subagentId?: string;
  subagentTask?: string;
  /** This approval cannot be satisfied by a session-wide or blanket approval. */
  explicitApprovalOnly?: boolean;
  resolve: (choice: ConfirmResult) => void;
}

type SetPendingFn = (confirmation: QueuedConfirmation | null) => void;

/**
 * Where the shown prompt stands among those asked since the queue was last empty.
 * Only prompts waiting at the same time count, such as those of parallel subagents.
 * The agent loop asks for one response's tool calls one by one, so each is 1 of 1.
 */
export interface QueuePosition {
  position: number;
  total: number;
}

type SetPositionFn = (position: QueuePosition | null) => void;

/** True when the org floor forbids a blanket session-wide auto-accept. */
export function blanketApprovalForbidden(floor: PermissionMode | undefined): boolean {
  return floor !== undefined && floor !== "auto-accept";
}

export class ConfirmationQueue {
  private queue: QueuedConfirmation[] = [];
  private activeItem: QueuedConfirmation | null = null;
  private setPending: SetPendingFn | null = null;
  private setPosition: SetPositionFn | null = null;
  /** Prompts that left the screen since the queue was last empty. */
  private settled = 0;
  private autoAccept = false;
  private permissionFloor: PermissionMode | undefined;

  bind(setPending: SetPendingFn, setPosition?: SetPositionFn): void {
    this.setPending = setPending;
    this.setPosition = setPosition ?? null;
  }

  /**
   * Set the org-managed permission floor. When the floor still requires
   * confirmation (anything other than auto-accept), a user's "Always" is
   * downgraded to a one-shot "yes" instead of flipping the queue to auto-accept —
   * otherwise the queue would silently approve every later tool despite the
   * loop/session mode being clamped to `ask`.
   */
  setPermissionFloor(floor: PermissionMode | undefined): void {
    this.permissionFloor = floor;
  }

  private blanketApprovalForbidden(): boolean {
    return blanketApprovalForbidden(this.permissionFloor);
  }

  resetAutoAccept(): void {
    this.autoAccept = false;
  }

  /** `signal` withdraws the prompt: aborting resolves it as "no" and removes it from display/queue. */
  enqueue(item: Omit<QueuedConfirmation, "resolve">, signal?: AbortSignal): Promise<ConfirmResult> {
    // Apply centrally so parent, native-agent and delegated prompts all retain
    // per-call HTTP consent, including while queued behind a generic Always.
    if (isMutatingFetchCall(item.toolName, item.input)) item = { ...item, explicitApprovalOnly: true };
    if (this.autoAccept && item.toolName !== "run_background_job" && !item.explicitApprovalOnly) {
      return Promise.resolve("always" as ConfirmResult);
    }
    if (signal?.aborted) return Promise.resolve("no" as ConfirmResult);

    return new Promise<ConfirmResult>((settle) => {
      const onAbort = (): void => this.withdraw(entry);
      const resolve = (choice: ConfirmResult): void => {
        signal?.removeEventListener("abort", onAbort);
        settle(choice);
      };
      const entry: QueuedConfirmation = { ...item, resolve };
      signal?.addEventListener("abort", onAbort, { once: true });

      if (!this.activeItem) {
        this.show(entry);
      } else {
        this.queue.push(entry);
        this.reportPosition();
      }
    });
  }

  /** `expected` is the prompt the caller answered; if a different prompt is displayed now, nothing is resolved. */
  resolve(choice: ConfirmResult, expected?: { readonly resolve: unknown }): ConfirmResult | undefined {
    if (expected && expected !== this.activeItem) return undefined;
    if (this.activeItem) {
      // These approvals are one-shot: they must not be satisfied or widened by
      // a blanket approval intended for another tool.
      if (this.activeItem.explicitApprovalOnly && choice === "always") choice = "no";
      // An org permission floor that requires confirmation forbids a blanket
      // session-wide auto-accept: normalize "Always" to a one-shot "yes" so the
      // next tool still prompts. Done before the autoAccept flag is set below.
      if (choice === "always" && this.blanketApprovalForbidden()) choice = "yes";
      // Background approval binds only to the displayed specification.
      if (choice === "always" && this.activeItem.toolName === "run_background_job") choice = "yes";
      const activeItem = this.activeItem;
      activeItem.resolve(choice);
      this.activeItem = null;
      this.settled++;

      if (choice === "always" && !activeItem.explicitApprovalOnly) {
        this.autoAccept = true;
        this.queue = this.queue.filter((queued) => {
          if (queued.toolName === "run_background_job" || queued.explicitApprovalOnly) return true;
          queued.resolve("always");
          return false;
        });
      }

      this.dequeue();
      return choice;
    }
  }

  /** Resolve a withdrawn (aborted) confirmation as "no", wherever it is. */
  private withdraw(entry: QueuedConfirmation): void {
    if (this.activeItem === entry) {
      this.activeItem = null;
      this.settled++;
      entry.resolve("no");
      this.dequeue();
      return;
    }
    const index = this.queue.indexOf(entry);
    if (index !== -1) {
      this.queue.splice(index, 1);
      entry.resolve("no");
      this.reportPosition();
    }
  }

  /** Reject all pending and active confirmations for a specific subagent,
   *  resolving them as "no" so the tool call fails and the loop can exit. */
  rejectBySubagentId(subagentId: string): void {
    // Reject queued items
    this.queue = this.queue.filter((entry) => {
      if (entry.subagentId === subagentId) {
        entry.resolve("no");
        return false;
      }
      return true;
    });
    // Reject the active item if it belongs to this subagent
    if (this.activeItem?.subagentId === subagentId) {
      this.activeItem.resolve("no");
      this.activeItem = null;
      this.settled++;
      this.dequeue();
    } else {
      this.reportPosition();
    }
  }

  clear(): void {
    // Unblock callers awaiting confirmation when the active turn is cancelled.
    this.activeItem?.resolve("no");
    for (const entry of this.queue) entry.resolve("no");
    this.queue = [];
    this.activeItem = null;
    this.autoAccept = false;
    this.settled = 0;
    this.setPending?.(null);
    this.reportPosition();
  }

  private show(entry: QueuedConfirmation): void {
    this.activeItem = entry;
    this.setPending?.(entry);
    this.reportPosition();
  }

  private dequeue(): void {
    const next = this.queue.shift();
    if (next) {
      this.show(next);
    } else {
      this.settled = 0;
      this.setPending?.(null);
      this.reportPosition();
    }
  }

  private reportPosition(): void {
    if (!this.activeItem) {
      this.setPosition?.(null);
      return;
    }
    const position = this.settled + 1;
    this.setPosition?.({ position, total: position + this.queue.length });
  }
}
