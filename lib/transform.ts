import type { DcpOptions } from "./config";
import type { Logger } from "./logger";
import {
  maybeContextNudge,
  maybeIterationNudge,
  maybePruneAck,
  takeManualPruneReminder,
  type UsageTracker,
} from "./nudges";
import {
  applyCompressionBlocks,
  injectBoundaryTags,
  normalizeLegacyBlockKeys,
  pruneToolOutputs,
} from "./prune";
import { createSyntheticBlockMessage } from "./transcript/edit";
import { FALLBACK_CONTEXT_WINDOW } from "./constants";
import { PRUNE_TOOL_NAME } from "./prune-tool";
import { formatBlockRef, type RefRegistry } from "./refs";
import type { TranscriptMirror } from "./transcript/mirror";
import { scanTranscript } from "./transcript/scan";
import { activeBlocks, reconcileRevertedState, type StateStore } from "./state/store";
import type { SessionState } from "./state/types";
import {
  buildStatsSnapshot,
  estimateTokens,
  measureMessagesChars,
  writeTuiStats,
  type DispatchMetrics,
  type SessionTotals,
  type TuiStatsSnapshot,
} from "./tui-bridge";
import { SYSTEM } from "./prompts";
import type { SystemPart, WireMessage } from "./types";

/**
 * The `ctx.session.hook("context", ...)` handler. Runs on every outbound model
 * dispatch and applies the full DCP pipeline to the transcript copy:
 *
 *   scan -> refs -> block application -> pruning -> boundary tags -> reminders
 *
 * All edits are outbound-only: array slots are replaced/spliced, never
 * deep-mutating stored session messages.
 */

/** Built-in agents whose prompts must stay untouched. */
const INTERNAL_AGENTS = new Set(["title", "compaction", "summary"]);

export const SYSTEM_PROMPT_MARKER = "You operate in a context-constrained environment.";

export interface SessionContextEvent {
  readonly sessionID: string;
  readonly agent: string;
  readonly model: { readonly providerID: string; readonly id: string; readonly variant?: string };
  /**
   * Effective tool set for this request, keyed by the name the model sees.
   *
   * REQUIRED in the current contract (`SessionContext.tools`,
   * packages/plugin/src/promise/session.ts:35) and optional here on purpose:
   * the published plugin runs against whatever opencode server the user has
   * installed, which can be older than the `@opencode/plugin` types it was
   * compiled against, so a runtime that never sends it must degrade to "assume
   * the tool is callable" rather than crash the context hook. Readers must keep
   * treating it as optional.
   */
  tools?: Record<string, { description?: string; input?: unknown }>;
  /**
   * Request generation options (`SessionRequest.options`,
   * packages/plugin/src/promise/session.ts:30). Same required-in-contract,
   * optional-here split as `tools`, for the same version-skew reason. No reader
   * today; DCP never rewrites generation options, only the transcript.
   */
  options?: Record<string, unknown>;
  system: SystemPart[];
  messages: WireMessage[];
}

export interface TransformDeps {
  config: DcpOptions;
  logger: Logger;
  store: StateStore;
  mirror: TranscriptMirror;
  usage: UsageTracker;
  isSubAgent(sessionId: string): Promise<boolean>;
  catalogContextLimit(providerID: string, modelId: string): Promise<number | undefined>;
  /** Publishes per-session stats to the TUI companion (optional). */
  publishStats?(input: {
    sessionId: string;
    model?: string;
    dispatch: DispatchMetrics;
    totals: SessionTotals;
  }): void;
}

/** Summarizes persisted session state for the TUI snapshot. */
export function sessionTotals(state: SessionState): SessionTotals {
  const active = state.activeBlockIds
    .map((id) => state.blocks[String(id)])
    .filter((block): block is NonNullable<typeof block> => block !== undefined);
  return {
    dispatches: state.stats.dispatches,
    compressRuns: state.stats.compressRuns,
    blocksActive: active.length,
    blocksTotal: Object.keys(state.blocks).length,
    blockTokensCovered: active.reduce((sum, block) => sum + Math.max(0, block.compressedTokens), 0),
    blockTokensSummaries: active.reduce((sum, block) => sum + Math.max(0, block.summaryTokens), 0),
    prunedTokensTotal: Math.max(0, state.stats.totalPrunedTokens),
    messagesCompressedActive: new Set(active.flatMap((block) => block.coveredKeys)).size,
  };
}

export function createContextHook(deps: TransformDeps) {
  return async function handleContext(event: SessionContextEvent): Promise<void> {
    try {
      if (INTERNAL_AGENTS.has(event.agent)) return;
      const messages = event.messages;
      if (!Array.isArray(messages) || messages.length === 0) return;

      const sessionId = event.sessionID;

      // Skip sub-agent sessions before any state/mirror work: they neither
      // need a store entry nor a dispatch-time store.lookup.
      if (!deps.config.allowSubAgents && (await deps.isSubAgent(sessionId))) {
        deps.logger.debug("skipping sub-agent session", { sessionId });
        return;
      }

      const runtime = await deps.store.ensure(sessionId);

      // Mirror first so the compress tool always has a fresh view.
      const index = scanTranscript(messages);
      deps.mirror.update(sessionId, index);

      // Rewrite legacy positional `tool#N` keys persisted by older builds into
      // today's scan keys before any covered-set is built (masking, ref skip,
      // boundary resolution all read block.coveredKeys).
      normalizeLegacyBlockKeys(runtime.state, index.keys, index.messages);

      // After a committed revert, keep blocks whose covered keys all survived
      // and deactivate only blocks/tools invalidated by the truncation.
      if (deps.store.consumeReverted(sessionId)) {
        const survivingKeys = new Set(index.keys);
        const survivingToolIds = new Set(index.tools.keys());
        const reconciled = reconcileRevertedState(
          runtime.state,
          runtime.refs,
          survivingKeys,
          survivingToolIds,
        );
        await deps.store.persist(sessionId);
        deps.logger.debug("reconciled DCP state after revert", {
          sessionId,
          removedBlocks: reconciled.removedBlocks,
          removedPrunedTools: reconciled.removedPrunedTools,
          activeBlocks: activeBlocks(runtime.state).length,
        });
      }

      const charsBefore = measureMessagesChars(messages);

      injectSystemPrompt(event);
      // Refs are a per-dispatch projection of the visible transcript: rebuild
      // the whole table from the inbound keys, in transcript order, skipping
      // the ones covered by active compression blocks (those messages are
      // invisible to the model, so it must never be shown an address for
      // them - and leaving them out is what keeps the numbering dense).
      //
      // The projection runs over the PRE-compression index on purpose: the
      // prune tool resolves `mNNNN` back through this table into the mirror
      // index (the inbound transcript), so every alias must name a key that
      // exists there. Survivors keep their `id:`/`tool:` keys across the
      // splice, which is why the post-compression re-scan below still finds
      // them.
      const coveredKeys = new Set(
        activeBlocks(runtime.state).flatMap((block) => block.coveredKeys),
      );
      const unaliased = projectRefs(runtime.refs, index.keys, coveredKeys);
      if (unaliased > 0) {
        deps.logger.warn("transcript exceeds message ref capacity; tail is unaddressable", {
          sessionId,
          unaliased,
        });
      }

      applyCompressionBlocks(runtime.state, messages, index.keys);
      pruneToolOutputs(runtime.state, messages, deps.config);

      // `messages` was mutated by the transforms above (covered ranges removed,
      // synthetic block messages spliced), so its indices no longer line up with
      // the pre-compression `index.keys`. Re-scan to get the post-compression key
      // list before injecting boundary tags, otherwise the model sees misaligned
      // (and conflicting) mNNNN IDs after the first compression.
      const postIndex = scanTranscript(messages);
      injectBoundaryTags(runtime.refs.byKey, messages, postIndex.keys);

      // Resolved once per dispatch: the nudge gate consumes it and it rides
      // the stats snapshot so the TUI can show measured window pressure.
      // Stays undefined when the catalog has no limit for the model - the
      // nudge then falls back to a safety default, the TUI to raw tokens.
      const modelContextLimit = await deps.catalogContextLimit(
        event.model.providerID,
        event.model.id,
      );

      await injectNudges(deps, event, postIndex.keys.length, runtime.state, modelContextLimit);

      publishDispatchStats(deps, {
        sessionId,
        model: `${event.model.providerID}/${event.model.id}`,
        agent: event.agent,
        messagesIn: messages.length,
        charsBefore,
        charsAfter: measureMessagesChars(messages),
        contextLimit: modelContextLimit,
      });
    } catch (error) {
      // A failing hook fails the dispatch - never let DCP break a request.
      deps.logger.warn("context transform failed; passing unmodified context", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
}

function injectSystemPrompt(event: SessionContextEvent): void {
  const alreadyPresent = event.system.some(
    (part) => part.type === "text" && part.text.includes(SYSTEM_PROMPT_MARKER),
  );
  if (alreadyPresent) return;
  event.system.push({ type: "text", text: SYSTEM.trimStart() });
}

/**
 * Rebuilds the ref table from the visible transcript keys, in order, so the
 * `mNNNN` tags the model reads are dense from `m0001` and ascend with the
 * transcript. Returns the number of keys that could not be aliased (0 unless
 * the transcript is larger than `MESSAGE_REF_MAX_INDEX`).
 */
function projectRefs(
  refs: RefRegistry,
  keys: string[],
  coveredKeys: ReadonlySet<string>,
): number {
  return refs.project(keys.filter((key) => !coveredKeys.has(key)));
}

function publishDispatchStats(
  deps: TransformDeps,
  input: {
    sessionId: string;
    model: string;
    agent: string;
    messagesIn: number;
    charsBefore: number;
    charsAfter: number;
    contextLimit?: number;
  },
): void {
  if (!deps.publishStats) return;
  const runtime = deps.store.peek(input.sessionId);
  if (!runtime) return;
  runtime.state.stats.dispatches += 1;
  try {
    deps.publishStats({
      sessionId: input.sessionId,
      model: input.model,
      dispatch: {
        at: Date.now(),
        agent: input.agent,
        model: input.model,
        messagesIn: input.messagesIn,
        tokensBefore: estimateTokens(input.charsBefore),
        tokensAfter: estimateTokens(input.charsAfter),
        contextLimit: input.contextLimit,
      },
      totals: sessionTotals(runtime.state),
    });
  } catch {
    // Display-only bridge.
  }
}

async function injectNudges(
  deps: TransformDeps,
  event: SessionContextEvent,
  messageCount: number,
  state: SessionState,
  modelContextLimit: number | undefined,
): Promise<void> {
  const reminders: string[] = [];

  // A context nudge is only actionable when the model can actually call
  // `prune`. Core refuses a call whose tool is absent from the request's
  // definition map ("Tool is not available for this request"), so when another
  // transform dropped the tool, or permission rules hid it, or registration
  // failed, the reminder would be pure noise. `tools` is optional because
  // older betas never sent it - there we keep nudging rather than going silent.
  // Computed up front because the manual-prune reminder below is gated the same
  // way: it asks for the identical call, so it is equally noise without the tool.
  const canPrune = !event.tools || Object.hasOwn(event.tools, PRUNE_TOOL_NAME);

  // `/dcp-prune` (lib/commands.ts) arms a one-shot reminder before prompting.
  // It is released ONLY by a dispatch that actually carries the command's
  // stored turn - see `carriesPruneRequest` for why the next dispatch is not
  // necessarily that one. A dispatch carrying the request always CONSUMES the
  // entry, even when it cannot honor it: leaving it armed would let "prune now"
  // resurface on a later, unrelated turn. Reaching here also means the
  // internal-agent and sub-agent skips already returned, so the parent session's
  // reminder is consumed by the parent's own dispatch, never a skipped one.
  const manualPrune = takeManualPruneReminder(event.sessionID, event.messages);
  if (manualPrune && canPrune) reminders.push(manualPrune);

  // Context pressure is the max of two independent estimates:
  // - the provider-reported usage delta (`UsageTracker`). Exact while warm,
  //   but blind to 0 across a full baseline-rebuild window: after a process
  //   restart or a revert/compaction reset, the first `session.usage.updated`
  //   only re-arms the baseline and only the second produces a delta.
  // - the measured transcript size (this hook, post-transforms, ~4 chars per
  //   token). Always available, slightly rough (excludes the system prompt).
  // The max keeps the nudge armed for near-full windows even when the tracker
  // is blind - without it, a ~98%-of-window transcript dispatched right after
  // a restart/revert is never asked to prune and can overflow the window.
  const measuredTokens = estimateTokens(measureMessagesChars(event.messages));
  // The same measurement also reseeds the tracker itself (no-op while warm),
  // so first-dispatch consumers of `totalFor` - like the prune tool's usage
  // note - are not blind after a restart or revert either.
  deps.usage.seed(event.sessionID, measuredTokens);
  // A provider delta recorded BEFORE the newest prune describes the pre-prune
  // prompt: max()ing it back in would re-nudge the model with the exact number
  // it just acted on. The gate is the ack's OWN condition - a prune still owing
  // its one acknowledgement (`pruneSeq > pruneAckSeq`, read before
  // `maybePruneAck` consumes it below) - and not `UsageTracker.isStale`: the
  // tracker's epoch lives only in process memory, so after a plugin reload or
  // server restart `isStale` is false while the persisted `pruneSeq`/`usageAfter`
  // still owe the model the number its prune result quoted.
  const ackPending = state.pruneSeq > state.pruneAckSeq;
  // The record for that owed ack. `usageAfter` is the prune tool's own
  // post-prune estimate - the only figure that counts the system prompt and
  // tool definitions the measurement above cannot see - so it floors the ack.
  const lastCompression = state.stats.recentCompressions.at(-1);
  const usageTokens = ackPending
    ? Math.max(measuredTokens, lastCompression?.usageAfter ?? 0)
    : Math.max(deps.usage.totalFor(event.sessionID), measuredTokens);
  // The window is always defined: an unlisted/limit-less model falls back to
  // the default, so every reminder can name both denominators.
  const window = modelContextLimit ?? FALLBACK_CONTEXT_WINDOW;

  // A completed prune answers its own pressure reminder on this dispatch -
  // before any new nudge can fire off the pre-prune estimate.
  const ack = maybePruneAck({
    state,
    config: deps.config,
    usageTokens,
    modelContextLimit: window,
    messageCount,
    blockRef: lastCompression ? formatBlockRef(lastCompression.blockId) : undefined,
    messagesCovered: lastCompression?.messagesCovered,
  });
  if (ack) {
    // The ack supersedes this dispatch's nudge: it carries the current number
    // and resolves the reminder the model just acted on.
    reminders.push(ack);
  } else {
    // Gated on `canPrune` (computed above, and shared with the manual reminder):
    // without the tool, a nudge is pure noise.
    if (canPrune && usageTokens > 0) {
      const nudge = maybeContextNudge({
        state,
        config: deps.config,
        usageTokens,
        modelContextLimit: window,
        messageCount,
      });
      if (nudge) reminders.push(nudge);
    }
  }

  const iterationNudge = maybeIterationNudge({
    config: deps.config,
    messagesSinceUserTurn: countMessagesSinceLastUserTurn(event.messages),
  });
  if (iterationNudge) reminders.push(iterationNudge);

  if (reminders.length > 0 && event.messages.length > 0) {
    event.messages.push(createSyntheticBlockMessage(reminders.join("\n\n")));
  }
}

function countMessagesSinceLastUserTurn(messages: WireMessage[]): number {
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === "user") break;
    count++;
  }
  return count;
}
