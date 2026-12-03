import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveOptions } from "../lib/config";
import { createLogger } from "../lib/logger";
import { UsageTracker } from "../lib/nudges";
import { activeBlocks, applyCompression, StateStore, TAIL_ANCHOR, type JsonStorage } from "../lib/state/store";
import { TranscriptMirror } from "../lib/transcript/mirror";
import { createContextHook, type SessionContextEvent } from "../lib/transform";
import type { WireMessage } from "../lib/types";

function userMsg(id: string, text: string): WireMessage {
  return { id, role: "user", content: [{ type: "text", text }] };
}

function assistantMsg(id: string, text: string): WireMessage {
  return { id, role: "assistant", content: [{ type: "text", text }] };
}

function toolMsg(id: string, callId: string, output: string): WireMessage {
  return {
    id,
    role: "tool",
    content: [{ type: "tool-result", id: callId, name: "read", result: { type: "text", value: output } }],
  };
}

function memoryStorage(): JsonStorage & { writes: number } {
  const data = new Map<string, unknown>();
  const storage = {
    writes: 0,
    async get(key: string) {
      return data.get(key);
    },
    async set(key: string, value: unknown) {
      storage.writes += 1;
      data.set(key, structuredClone(value));
    },
    async remove(key: string) {
      data.delete(key);
    },
  };
  return storage;
}

function makeHook(store: StateStore) {
  const mirror = new TranscriptMirror();
  const usage = new UsageTracker();
  const hook = createContextHook({
    config: resolveOptions({}, () => {}),
    logger: createLogger(false),
    store,
    mirror,
    usage,
    isSubAgent: async () => false,
    catalogContextLimit: async () => 200_000,
  });
  return { hook, mirror, usage };
}

function makeEvent(sessionID: string, messages: WireMessage[]): SessionContextEvent {
  return {
    sessionID,
    agent: "build",
    model: { providerID: "test", id: "test-model" },
    system: [],
    messages,
  };
}

test("reverting only the latest unpruned turn preserves all earlier compression blocks", async () => {
  const storage = memoryStorage();
  const store = new StateStore(storage);
  const { hook } = makeHook(store);
  const sessionId = "ses_revert_tail";

  const runtime = await store.ensure(sessionId);
  applyCompression({
    state: runtime.state,
    refs: runtime.refs,
    topic: "turn 1",
    summary: "Summary of turn 1",
    coveredKeys: ["id:u1", "id:a1"],
    coveredToolIds: [],
    coveredTokens: 4000,
    consumedBlockIds: [],
    anchorKey: "id:u2",
  });
  applyCompression({
    state: runtime.state,
    refs: runtime.refs,
    topic: "turn 2",
    summary: "Summary of turn 2",
    coveredKeys: ["id:u2", "id:a2"],
    coveredToolIds: [],
    coveredTokens: 5000,
    consumedBlockIds: [],
    anchorKey: "id:u3",
  });
  runtime.state.nudgeAnchors = [10];

  // Revert removes u3/a3 (the latest unpruned turn), leaving u1..a2 intact,
  // followed by a new user message u4.
  store.markReverted(sessionId);
  const messages = [
    userMsg("u1", "first"),
    assistantMsg("a1", "first reply"),
    userMsg("u2", "second"),
    assistantMsg("a2", "second reply"),
    userMsg("u4", "new follow-up"),
  ];
  await hook(makeEvent(sessionId, messages));

  // Both earlier blocks survive; block 2's reverted anchorKey becomes TAIL_ANCHOR.
  assert.deepEqual(runtime.state.activeBlockIds, [1, 2]);
  assert.equal(runtime.state.blocks["1"]?.anchorKey, "id:u2");
  assert.equal(runtime.state.blocks["2"]?.anchorKey, TAIL_ANCHOR);
  assert.equal(runtime.state.pruneAckSeq, runtime.state.pruneSeq);
  assert.deepEqual(runtime.state.nudgeAnchors, []);
  assert.ok(storage.writes >= 1, "reconciled state is persisted");

  // Outbound transcript keeps both compressed summaries before u4 (no restored raw history).
  assert.equal(messages.length, 3);
  assert.match(JSON.stringify(messages[0]), /Summary of turn 1/);
  assert.match(JSON.stringify(messages[1]), /Summary of turn 2/);
  assert.equal(messages[2]?.id, "u4");
});

test("reverting past or into a compression block deactivates only affected blocks", async () => {
  const store = new StateStore(undefined);
  const { hook } = makeHook(store);
  const sessionId = "ses_revert_partial";

  const runtime = await store.ensure(sessionId);
  applyCompression({
    state: runtime.state,
    refs: runtime.refs,
    topic: "block 1",
    summary: "Summary 1",
    coveredKeys: ["id:u1", "id:a1"],
    coveredToolIds: [],
    coveredTokens: 3000,
    consumedBlockIds: [],
    anchorKey: "id:u2",
  });
  applyCompression({
    state: runtime.state,
    refs: runtime.refs,
    topic: "block 2 (partially reverted)",
    summary: "Summary 2",
    coveredKeys: ["id:u2", "id:a2"],
    coveredToolIds: [],
    coveredTokens: 3000,
    consumedBlockIds: [],
    anchorKey: "id:u3",
  });
  applyCompression({
    state: runtime.state,
    refs: runtime.refs,
    topic: "block 3 (wholly reverted)",
    summary: "Summary 3",
    coveredKeys: ["id:u3", "id:a3"],
    coveredToolIds: [],
    coveredTokens: 3000,
    consumedBlockIds: [],
    anchorKey: TAIL_ANCHOR,
  });

  // Revert drops a2, u3, a3: u2 survives, so block 2 is partially reverted and
  // block 3 is wholly reverted. Only block 1 remains intact.
  store.markReverted(sessionId);
  const messages = [
    userMsg("u1", "first"),
    assistantMsg("a1", "first reply"),
    userMsg("u2", "second"),
  ];
  await hook(makeEvent(sessionId, messages));

  assert.deepEqual(runtime.state.activeBlockIds, [1]);
  assert.equal(runtime.state.blocks["1"]?.active, true);
  assert.equal(runtime.state.blocks["2"]?.active, false);
  assert.equal(runtime.state.blocks["3"]?.active, false);
  assert.equal(messages.length, 2);
  assert.match(JSON.stringify(messages[0]), /Summary 1/);
  assert.equal(messages[1]?.id, "u2");
});

test("reconciling after revert drops prunedTools for reverted calls while keeping surviving ones", async () => {
  const store = new StateStore(undefined);
  const { hook } = makeHook(store);
  const sessionId = "ses_revert_tools";

  const runtime = await store.ensure(sessionId);
  runtime.state.prunedTools = {
    call_keep: 500,
    call_reverted: 800,
  };

  store.markReverted(sessionId);
  const messages: WireMessage[] = [
    userMsg("u1", "go"),
    {
      id: "a1",
      role: "assistant",
      content: [{ type: "tool-call", id: "call_keep", name: "read", input: { path: "a.ts" } }],
    },
    toolMsg("t1", "call_keep", "big output"),
    userMsg("u2", "retry"),
  ];
  await hook(makeEvent(sessionId, messages));

  assert.deepEqual(runtime.state.prunedTools, { call_keep: 500 });
  assert.equal(activeBlocks(runtime.state).length, 0);
});

test("reverting all prior messages deactivates all blocks on the next dispatch", async () => {
  const store = new StateStore(undefined);
  const { hook } = makeHook(store);
  const sessionId = "ses_revert_all";

  const runtime = await store.ensure(sessionId);
  applyCompression({
    state: runtime.state,
    refs: runtime.refs,
    topic: "old",
    summary: "Old summary",
    coveredKeys: ["id:u1", "id:a1"],
    coveredToolIds: [],
    coveredTokens: 3000,
    consumedBlockIds: [],
    anchorKey: TAIL_ANCHOR,
  });

  store.markReverted(sessionId);
  const messages = [userMsg("u_new", "fresh start")];
  await hook(makeEvent(sessionId, messages));

  assert.deepEqual(runtime.state.activeBlockIds, []);
  assert.equal(runtime.state.blocks["1"]?.active, false);
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.id, "u_new");
});
