/**
 * Track B contract test: replay a complete 2.6.6 session through
 * `V2EventTranslator` and validate EVERY emitted frame against the OpenAPI
 * `V2Event` anyOf via contrib/v26-contract-harness.ts.
 *
 * Covered: conversation (text/reasoning), tools (success/error/dangling),
 * permission, AskUser + Plan forms, compaction, steer/inbox, abort, error,
 * fork, viewed, agent/model selection, metadata/archive lifecycle, deletion.
 *
 * Run: npx tsx contrib/v26-track-b.test.ts
 */

import assert from "node:assert/strict";
import { assertMatchesV2Event } from "./v26-contract-harness.js";
import {
  createServerConnectedEvent,
  filterV2Frames,
  parseTypesParam,
  V2_DURABLE_VERSION_2_EVENT_TYPES,
  V2EventTranslator,
  V2EventTypeFilter,
  type V2TranslatorEvent,
} from "../src/v2/events.js";
import type { FormBridgeLike, V2Envelope, V2FormField, V2FormInfo } from "../src/v2/types.js";
import type {
  OCAssistantMessage,
  OCQuestionInfo,
  OCQuestionRequest,
  OCSession,
  OCSessionStatus,
  OCTextPart,
  OCToolPart,
  OCToolState,
  OCUserMessage,
  OCPermissionRequest,
  OCReasoningPart,
} from "../src/types.js";

// ---------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------

const DIRECTORY = "/tmp/opencode/track-b";
const SES = "ses_0123456789abcdef0123456789abcdef";
const SES2 = "ses_fedcba9876543210fedcba9876543210";
const SES_FORK = "ses_11111111111111111111111111111111";
const MSG_USER = "msg_0000000000000001";
const MSG_USER2 = "msg_0000000000000002";
const MSG_ASST = "msg_0000000000000010";
const MSG_ASST2 = "msg_0000000000000011";
const PER = "per_0000000000000001";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

let clock = 1_700_000_000_000;
const tick = (): number => ++clock;

let eventCounter = 0;

let checks = 0;
let validatedFrames = 0;
function check(condition: unknown, label: string): asserts condition {
  checks += 1;
  assert.ok(condition, label);
}

function tokens(input = 10, output = 4, reasoning = 2): OCAssistantMessage["tokens"] {
  return { input, output, reasoning, cache: { read: 1, write: 2 } };
}

function sessionInfo(overrides: Partial<OCSession> = {}): OCSession {
  return {
    id: SES,
    projectID: DIRECTORY,
    directory: DIRECTORY,
    title: "Track B Replay",
    version: "2.6.6",
    time: { created: clock, updated: clock },
    ...overrides,
  };
}

function assistantInfo(id: string, overrides: Partial<OCAssistantMessage> = {}): OCAssistantMessage {
  return {
    id,
    sessionID: SES,
    role: "assistant",
    time: { created: tick() },
    parentID: MSG_USER,
    modelID: "droid-model",
    providerID: "factory",
    mode: "build",
    path: { cwd: DIRECTORY, root: DIRECTORY },
    cost: 0.0025,
    tokens: tokens(),
    ...overrides,
  };
}

function userInfo(id = MSG_USER): OCUserMessage {
  return {
    id,
    sessionID: SES,
    role: "user",
    time: { created: tick() },
    agent: "build",
    model: { providerID: "factory", modelID: "droid-model" },
  };
}

function textPart(id: string, text: string, opts: { end?: boolean; messageID?: string; start?: number } = {}): OCTextPart {
  return {
    id,
    sessionID: SES,
    messageID: opts.messageID ?? MSG_ASST,
    type: "text",
    text,
    time: { start: opts.start ?? tick(), ...(opts.end === true ? { end: tick() } : {}) },
  };
}

function reasoningPart(id: string, text: string, opts: { end?: boolean; messageID?: string } = {}): OCReasoningPart {
  return {
    id,
    sessionID: SES,
    messageID: opts.messageID ?? MSG_ASST,
    type: "reasoning",
    text,
    time: { start: tick(), ...(opts.end === true ? { end: tick() } : {}) },
  };
}

function toolPart(callID: string, state: OCToolState, messageID = MSG_ASST, tool = "read_file"): OCToolPart {
  return { id: `prt_${callID}`, sessionID: SES, messageID, type: "tool", callID, tool, state };
}

function partEvent(part: OCTextPart | OCReasoningPart | OCToolPart, delta?: string): V2TranslatorEvent {
  return {
    type: "message.part.updated",
    properties: delta === undefined ? { part } : { part, delta },
  };
}

function statusEvent(status: OCSessionStatus, sessionID = SES): V2TranslatorEvent {
  return { type: "session.status", properties: { sessionID, status } };
}

function questionRequest(id: string, questions: OCQuestionInfo[], sessionID = SES): OCQuestionRequest {
  return { id, sessionID, questions };
}

const permissionRequest: OCPermissionRequest = {
  id: PER,
  sessionID: SES,
  permission: "bash",
  patterns: ["ls -la"],
  metadata: { command: "ls -la" },
  always: ["bash"],
  tool: { messageID: MSG_ASST, callID: "call_perm" },
};

/** Track C bridge stand-in: deterministic ^frm_ ids, valid Form.Info fields. */
class MockFormBridge implements FormBridgeLike {
  readonly forms = new Map<string, V2FormInfo>();

  list(): V2FormInfo[] {
    return [...this.forms.values()];
  }

  forSession(sessionID: string): V2FormInfo[] {
    return this.list().filter((form) => form.sessionID === sessionID);
  }

  get(formID: string): V2FormInfo | undefined {
    return this.forms.get(formID);
  }

  reply(): boolean {
    return true;
  }

  cancel(): boolean {
    return true;
  }

  toForm(request: OCQuestionRequest, _directory: string): V2FormInfo {
    const fields: V2FormField[] = request.questions.map((question, index) => {
      const options = question.options.map((option) => ({
        value: option.label,
        label: option.label,
        description: option.description,
      }));
      const base = {
        key: `q${index}`,
        title: question.header,
        description: question.question,
      };
      if (question.multiple === true) {
        return { type: "multiselect", ...base, options, ...(question.custom === true ? { custom: true } : {}) };
      }
      return {
        type: "string",
        ...base,
        ...(options.length > 0 ? { options } : {}),
        ...(question.custom === true ? { custom: true } : {}),
      };
    });
    const form: V2FormInfo = {
      id: `frm_${request.id.replace(/^que_/, "")}`,
      sessionID: request.sessionID,
      title: request.questions[0]?.header ?? "Question",
      fields: fields.length > 0 ? fields : [{ type: "string", key: "q0", title: "Response" }],
    };
    this.forms.set(form.id, form);
    return form;
  }
}

// ---------------------------------------------------------------------
// Replay harness
// ---------------------------------------------------------------------

interface Replay {
  translator: V2EventTranslator;
  frames: V2Envelope[];
}

function createReplay(options: { forms?: FormBridgeLike } = {}): Replay {
  const translator = new V2EventTranslator({
    ...(options.forms !== undefined ? { forms: options.forms } : {}),
    now: () => tick(),
    eventID: () => `evt_${(++eventCounter).toString(16).padStart(8, "0")}`,
  });
  return { translator, frames: [] };
}

function send(replay: Replay, event: V2TranslatorEvent): V2Envelope[] {
  const frames = replay.translator.translate(DIRECTORY, event);
  for (const frame of frames) {
    check(/^evt_/.test(frame.id), `event id ${frame.id} matches ^evt_`);
    assertMatchesV2Event(frame);
    validatedFrames += 1;
  }
  replay.frames.push(...frames);
  return frames;
}

function durableFrames(replay: Replay): Array<V2Envelope & { durable: NonNullable<V2Envelope["durable"]> }> {
  return replay.frames.filter(
    (frame): frame is V2Envelope & { durable: NonNullable<V2Envelope["durable"]> } => frame.durable !== undefined,
  );
}

function durableOfType(replay: Replay, type: string): Array<NonNullable<V2Envelope["durable"]>> {
  return durableFrames(replay)
    .filter((frame) => frame.type === type)
    .map((frame) => frame.durable);
}

// ---------------------------------------------------------------------
// Test 1: complete session replay
// ---------------------------------------------------------------------

function testCompleteReplay(): Replay {
  const forms = new MockFormBridge();
  const replay = createReplay({ forms });
  const info = sessionInfo();

  // -- lifecycle (§2.1) ------------------------------------------------
  send(replay, { type: "session.created", properties: { info } });
  send(replay, { type: "session.agent.selected", properties: { sessionID: SES, agent: "build" } });
  send(replay, {
    type: "model.changed",
    properties: { sessionID: SES, model: { providerID: "factory", modelID: "droid-model" } },
  });
  send(replay, { type: "session.viewed", properties: { sessionID: SES, idle: 42 } });
  send(replay, { type: "session.metadata.updated", properties: { sessionID: SES, metadata: { review: "r1" } } });
  send(replay, { type: "session.updated", properties: { info: { ...info, title: "Renamed Session" } } });
  send(replay, {
    type: "session.updated",
    properties: { info: { ...info, title: "Renamed Session", time: { ...info.time, archived: 123 } } },
  });
  send(replay, {
    type: "session.updated",
    properties: { info: { ...info, title: "Renamed Session", time: { created: info.time.created, updated: info.time.updated } } },
  });
  send(replay, {
    type: "session.instructions.updated",
    properties: { sessionID: SES, delta: { "src/instructions.md": HASH_A }, text: "instructions changed" },
  });

  // -- execution + conversation (§2.2) --------------------------------
  send(replay, statusEvent({ type: "busy" }));
  send(replay, { type: "message.updated", properties: { info: userInfo() } });
  send(replay, partEvent(textPart("prt_user_text", "hello", { messageID: MSG_USER, end: true })));
  send(replay, { type: "message.updated", properties: { info: assistantInfo(MSG_ASST) } });

  // text part 0: started -> first-token/streamed -> deltas -> ended
  send(replay, partEvent(textPart("prt_text_0", "")));
  send(replay, partEvent(textPart("prt_text_0", "Hel"), "Hel"));
  send(replay, partEvent(textPart("prt_text_0", "Hello world", { end: true }), "lo world"));
  // text part 1: ordinal 1 for the same message
  send(replay, partEvent(textPart("prt_text_1", "")));
  send(replay, partEvent(textPart("prt_text_1", "second block", { end: true }), "second block"));
  // reasoning gets its own ordinal counter
  send(replay, partEvent(reasoningPart("prt_reason_0", "")));
  send(replay, partEvent(reasoningPart("prt_reason_0", "thinking...", { end: true }), "thinking..."));

  // tool 1: pending -> running -> completed (success, durable version 2)
  send(replay, partEvent(toolPart("call_ok", { status: "pending", input: {}, raw: '{"path":' })));
  send(
    replay,
    partEvent(
      toolPart("call_ok", {
        status: "running",
        input: { path: "/tmp/a" },
        title: "Read",
        metadata: { title: "Read" },
        time: { start: tick() },
      }),
    ),
  );
  send(
    replay,
    partEvent(
      toolPart("call_ok", {
        status: "completed",
        input: { path: "/tmp/a" },
        output: "file contents",
        title: "Read",
        metadata: { lines: 3 },
        time: { start: clock, end: tick() },
      }),
    ),
  );
  // duplicate terminal update must not re-emit success
  const duplicate = send(
    replay,
    partEvent(
      toolPart("call_ok", {
        status: "completed",
        input: { path: "/tmp/a" },
        output: "file contents",
        title: "Read",
        metadata: { lines: 3 },
        time: { start: clock, end: tick() },
      }),
    ),
  );
  check(duplicate.length === 0, "duplicate tool terminal update emits nothing");

  // tool 2: pending -> running -> error (failed, durable version 2)
  send(replay, partEvent(toolPart("call_err", { status: "pending", input: {}, raw: "{}" })));
  send(
    replay,
    partEvent(
      toolPart("call_err", {
        status: "running",
        input: { path: "/tmp/b" },
        time: { start: tick() },
      }),
    ),
  );
  send(
    replay,
    partEvent(
      toolPart("call_err", {
        status: "error",
        input: { path: "/tmp/b" },
        error: "boom",
        time: { start: clock, end: tick() },
      }),
    ),
  );

  // tool durable passthrough
  send(replay, {
    type: "session.tool.durable",
    properties: { sessionID: SES, assistantMessageID: MSG_ASST, id: "call_ok", data: { checkpoint: 1 } },
  });

  // -- permission (§2.4) ----------------------------------------------
  send(replay, { type: "permission.asked", properties: permissionRequest });
  send(replay, {
    type: "permission.replied",
    properties: { sessionID: SES, requestID: PER, reply: "once" },
  });

  // -- AskUser form ---------------------------------------------------
  const askRequest = questionRequest("que_ask_1", [
    {
      question: "Which color?",
      header: "Color",
      options: [
        { label: "Red", description: "warm" },
        { label: "Blue", description: "cool" },
      ],
    },
    {
      question: "Pick tags",
      header: "Tags",
      multiple: true,
      options: [
        { label: "a", description: "" },
        { label: "b", description: "" },
        { label: "c", description: "" },
      ],
    },
  ]);
  send(replay, { type: "question.asked", properties: askRequest });
  send(replay, {
    type: "question.replied",
    properties: { sessionID: SES, requestID: askRequest.id, answers: [["Red"], ["a", "b"]] },
  });

  // -- Plan approval form --------------------------------------------
  const planRequest = questionRequest("que_plan_1", [
    {
      question: "Approve this plan?",
      header: "Plan",
      options: [
        { label: "Approve", description: "apply the plan" },
        { label: "Revise", description: "keep planning" },
      ],
    },
  ]);
  send(replay, { type: "question.asked", properties: planRequest });
  send(replay, {
    type: "question.rejected",
    properties: { sessionID: SES, requestID: planRequest.id },
  });

  // -- compaction (§2.3) ----------------------------------------------
  send(replay, {
    type: "session.compaction.started",
    properties: { sessionID: SES, reason: "manual", inputID: MSG_USER },
  });
  send(replay, { type: "session.compaction.delta", properties: { sessionID: SES, text: "Summarizing" } });
  send(replay, {
    type: "session.compaction.ended",
    properties: {
      sessionID: SES,
      text: "Summary done",
      cost: 0.01,
      tokens: { input: 5, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  });

  // -- steer / inbox (§2.3) -------------------------------------------
  send(replay, {
    type: "session.inbox.enqueued",
    properties: {
      sessionID: SES,
      inboxID: "msg_inbox_1",
      item: { type: "user", payload: { text: "steer me" }, delivery: "steer" },
    },
  });
  send(replay, {
    type: "session.inbox.delivery.changed",
    properties: { sessionID: SES, inboxID: "msg_inbox_1", delivery: "queue" },
  });
  send(replay, { type: "session.inbox.delivered", properties: { sessionID: SES, inboxID: "msg_inbox_1" } });
  send(replay, {
    type: "session.inbox.enqueued",
    properties: {
      sessionID: SES,
      inboxID: "msg_inbox_2",
      item: { type: "user", payload: { text: "cancel me" }, delivery: "queue" },
    },
  });
  send(replay, { type: "session.inbox.cancelled", properties: { sessionID: SES, inboxID: "msg_inbox_2" } });

  // -- finish first step, start a steered step ------------------------
  send(replay, {
    type: "message.updated",
    properties: { info: assistantInfo(MSG_ASST, { time: { created: clock, completed: tick() }, finish: "stop" }) },
  });
  send(replay, statusEvent({ type: "idle" }));
  send(replay, { type: "session.idle", properties: { sessionID: SES } });
  send(replay, statusEvent({ type: "busy" }));
  send(replay, {
    type: "message.updated",
    properties: { info: assistantInfo(MSG_ASST2, { parentID: MSG_USER2 }) },
  });

  // -- abort with a dangling tool -------------------------------------
  send(
    replay,
    partEvent(
      toolPart("call_dangling", {
        status: "running",
        input: { path: "/tmp/c" },
        time: { start: tick() },
      }),
    ),
  );
  send(replay, { type: "session.aborted", properties: { sessionID: SES, reason: "user" } });
  send(replay, { type: "session.idle", properties: { sessionID: SES } });

  // -- fork (§2.1, durable version 2) ---------------------------------
  send(replay, {
    type: "session.forked",
    properties: {
      sessionID: SES_FORK,
      parentID: SES,
      boundary: { type: "before", messageID: MSG_USER },
      instructions: { "src/instructions.md": HASH_B },
      instructionEntries: [{ key: "a", value: { nested: true }, removed: false }],
    },
  });

  // -- deletion reclaims the aggregate --------------------------------
  send(replay, { type: "session.deleted", properties: { info } });

  // -- assertions on the replay --------------------------------------
  const firstToken = replay.frames.filter(
    (frame) => frame.type === "session.step.first-token" && (frame.data as { assistantMessageID?: string }).assistantMessageID === MSG_ASST,
  );
  check(firstToken.length === 1, "first-token emitted exactly once per step");
  const streamed = replay.frames.filter(
    (frame) => frame.type === "session.step.streamed" && (frame.data as { assistantMessageID?: string }).assistantMessageID === MSG_ASST,
  );
  check(streamed.length === 1, "streamed emitted exactly once per step");

  const textStartOrdinals = replay.frames
    .filter((frame) => frame.type === "session.text.started" && (frame.data as { assistantMessageID?: string }).assistantMessageID === MSG_ASST)
    .map((frame) => (frame.data as { ordinal: number }).ordinal);
  check(JSON.stringify(textStartOrdinals) === JSON.stringify([0, 1]), `text ordinals per message are [0,1], got ${JSON.stringify(textStartOrdinals)}`);
  const reasoningStartOrdinals = replay.frames
    .filter((frame) => frame.type === "session.reasoning.started")
    .map((frame) => (frame.data as { ordinal: number }).ordinal);
  check(JSON.stringify(reasoningStartOrdinals) === JSON.stringify([0]), "reasoning ordinal counter is independent from text");

  const success = replay.frames.filter((frame) => frame.type === "session.tool.success");
  const failed = replay.frames.filter((frame) => frame.type === "session.tool.failed");
  check(success.length === 1, "exactly one tool success");
  check(failed.length === 2, `exactly two tool failures (error + dangling), got ${failed.length}`);
  check(
    !failed.some((frame) => (frame.data as { id?: string }).id === "call_ok"),
    "a succeeded tool never also fails",
  );
  check(
    failed.some((frame) => (frame.data as { id?: string }).id === "call_dangling"),
    "dangling tool is failed on abort",
  );

  const interrupted = replay.frames.filter((frame) => frame.type === "session.execution.interrupted");
  check(interrupted.length === 1, "abort emits one execution.interrupted");
  const succeeded = replay.frames.filter((frame) => frame.type === "session.execution.succeeded");
  check(succeeded.length === 1, "only the completed execution succeeds; the aborted one does not");

  const formCreated = replay.frames.filter((frame) => frame.type === "form.created");
  const formReplied = replay.frames.filter((frame) => frame.type === "form.replied");
  const formCancelled = replay.frames.filter((frame) => frame.type === "form.cancelled");
  check(formCreated.length === 2, "AskUser + Plan each create a form");
  check(formReplied.length === 1, "AskUser form is replied");
  check(formCancelled.length === 1, "Plan form is cancelled");
  const askedFormIDs = formCreated.map((frame) => (frame.data as { form: { id: string } }).form.id);
  check(
    JSON.stringify(askedFormIDs) === JSON.stringify(["frm_ask_1", "frm_plan_1"]),
    `forms are converted through the injected bridge, got ${JSON.stringify(askedFormIDs)}`,
  );

  return replay;
}

// ---------------------------------------------------------------------
// Test 2: durable sequencing invariants
// ---------------------------------------------------------------------

function testDurableSequencing(): void {
  const replay = createReplay();

  send(replay, { type: "session.created", properties: { info: sessionInfo() } });
  send(replay, statusEvent({ type: "busy" }));
  send(replay, { type: "message.updated", properties: { info: assistantInfo(MSG_ASST) } });
  send(replay, partEvent(textPart("prt_seq_0", "")));
  send(replay, partEvent(textPart("prt_seq_0", "abc"), "abc"));

  // A pure delta is non-durable: it must not consume a seq.
  const beforeDelta = durableFrames(replay).length;
  send(replay, partEvent(textPart("prt_seq_0", "abcd"), "d"));
  check(durableFrames(replay).length === beforeDelta, "non-durable delta adds no durable frame");

  const lastDurableBefore = durableFrames(replay).at(-1)!;
  send(replay, partEvent(textPart("prt_seq_0", "abcdef", { end: true }), "ef"));
  const lastDurableAfter = durableFrames(replay).at(-1)!;
  check(
    lastDurableAfter.durable.seq === lastDurableBefore.durable.seq + 1,
    "one durable event consumes exactly one seq",
  );

  const afterFirstTurn = durableFrames(replay).length;
  send(replay, { type: "session.idle", properties: { sessionID: SES } });
  const afterIdle = durableFrames(replay);
  check(afterIdle.length > afterFirstTurn, "idle finalizes the step durably");
  const seqAfterIdle = afterIdle.at(-1)!.durable!.seq;

  // Next turn must continue the same aggregate counter, never restart at 1.
  send(replay, statusEvent({ type: "busy" }));
  send(replay, { type: "message.updated", properties: { info: assistantInfo(MSG_ASST2) } });
  const nextTurn = durableFrames(replay).slice(afterIdle.length);
  check(nextTurn.length > 0, "second turn emits durable events");
  check(nextTurn[0]!.durable?.aggregateID === SES, "aggregateID is the session id");
  check(
    nextTurn[0]!.durable?.seq === seqAfterIdle + 1,
    `seq continues after idle (${nextTurn[0]!.durable?.seq} === ${seqAfterIdle} + 1)`,
  );

  // Monotonic per aggregate across the full run.
  const seqs = durableFrames(replay)
    .filter((frame) => frame.durable.aggregateID === SES)
    .map((frame) => frame.durable.seq);
  for (let i = 1; i < seqs.length; i += 1) {
    check(seqs[i]! > seqs[i - 1]!, `seq strictly increases at index ${i} (${seqs[i - 1]} -> ${seqs[i]})`);
  }

  // A second aggregate starts independently at 1.
  send(replay, { type: "session.created", properties: { info: sessionInfo({ id: SES2 }) } });
  const second = durableOfType(replay, "session.created").at(-1)!;
  check(second.aggregateID === SES2 && second.seq === 1, "second aggregate starts at seq 1");

  // Deletion allocates version 2 at the end of the aggregate, then reclaims it.
  const lastSeq = durableFrames(replay)
    .filter((frame) => frame.durable.aggregateID === SES)
    .at(-1)!.durable.seq;
  const deleted = send(replay, { type: "session.deleted", properties: { info: sessionInfo() } });
  check(deleted.length === 1, "deleted emits one frame");
  check(deleted[0]!.durable?.version === 2, "session.deleted is durable version 2");
  check(deleted[0]!.durable?.seq === lastSeq + 1, "deleted continues the aggregate counter (then reclaims it)");

  send(replay, { type: "session.created", properties: { info: sessionInfo() } });
  const recreated = durableOfType(replay, "session.created").at(-1)!;
  check(recreated.seq === 1, "re-created aggregate restarts at seq 1 after deletion");
}

// ---------------------------------------------------------------------
// Test 3: durable version exceptions vs OpenAPI
// ---------------------------------------------------------------------

function testDurableVersions(replay: Replay): void {
  const expectedV2 = [...V2_DURABLE_VERSION_2_EVENT_TYPES];
  check(expectedV2.length === 5, "exactly five version-2 event types are declared");

  const versionsByType = new Map<string, Set<number>>();
  for (const frame of durableFrames(replay)) {
    const versions = versionsByType.get(frame.type) ?? new Set<number>();
    versions.add(frame.durable.version);
    versionsByType.set(frame.type, versions);
  }

  for (const type of expectedV2) {
    const versions = versionsByType.get(type);
    check(versions !== undefined, `replay actually emitted ${type}`);
    check(versions !== undefined && versions.size === 1 && versions.has(2), `${type} is durable version 2`);
  }
  for (const [type, versions] of versionsByType) {
    if (V2_DURABLE_VERSION_2_EVENT_TYPES.has(type)) continue;
    check(versions.size === 1 && versions.has(1), `${type} is durable version 1 (got ${[...versions]})`);
  }
}

// ---------------------------------------------------------------------
// Test 4: server.connected + types filtering
// ---------------------------------------------------------------------

function testConnectedAndFiltering(): void {
  const connected = createServerConnectedEvent(DIRECTORY);
  check(/^evt_/.test(connected.id), "connected id matches ^evt_");
  check(connected.type === "server.connected", "connected type");
  check(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(connected.data.stream),
    `connected data.stream is a UUID: ${connected.data.stream}`,
  );
  check(!("created" in connected), "server.connected has no created field (OpenAPI forbids extras)");
  assertMatchesV2Event(connected);

  const second = createServerConnectedEvent();
  check(second.data.stream !== connected.data.stream, "each connection gets a fresh stream UUID");
  check(!("location" in second), "connected omits location when no directory is given");
  assertMatchesV2Event(second);

  const translator = new V2EventTranslator();
  assertMatchesV2Event(translator.connected(DIRECTORY));

  const url = new URL("http://localhost/api/event?types=session.idle,session.text.delta&types=permission.asked");
  const parsed = parseTypesParam(url);
  check(parsed !== undefined, "comma separated + repeated types parse");
  check(
    JSON.stringify([...(parsed ?? [])].sort()) === JSON.stringify(["permission.asked", "session.idle", "session.text.delta"]),
    "types set contains all three entries",
  );
  check(parseTypesParam(new URL("http://localhost/api/event")) === undefined, "no types means unrestricted");
  check(parseTypesParam(new URL("http://localhost/api/event?types=")) === undefined, "empty types means unrestricted");
  check(parseTypesParam(new URLSearchParams("types=session.created"))?.has("session.created") === true, "URLSearchParams accepted");

  check(parsed !== undefined && parsed.has("session.idle"), "whitelisted type passes");
  check(parsed !== undefined && !parsed.has("session.created"), "unlisted type is filtered");
  check(parsed !== undefined && filterV2Frames([{ type: "server.connected" }], parsed).length === 1, "server.connected always passes");

  const frames = [{ type: "server.connected" }, { type: "session.idle" }, { type: "session.created" }];
  check(
    JSON.stringify(filterV2Frames(frames, parsed).map((frame) => frame.type)) ===
      JSON.stringify(["server.connected", "session.idle"]),
    "filter keeps the whitelist + connected",
  );

  const filter = V2EventTypeFilter.fromURL(url);
  check(!filter.unrestricted, "URL filter is restricted");
  check(filter.allows("server.connected") && filter.allows("session.idle") && !filter.allows("session.created"), "class filter agrees");
  check(V2EventTypeFilter.fromTypes(undefined).unrestricted, "undefined types is unrestricted");
  check(V2EventTypeFilter.fromTypes([]).unrestricted, "empty types is unrestricted");

  // `translate(..., types)` filters output but still advances the state machine.
  const replay = createReplay();
  const onlyIdle = new Set(["session.idle"]);
  const created = replay.translator.translate(DIRECTORY, { type: "session.created", properties: { info: sessionInfo() } }, onlyIdle);
  check(created.length === 0, "filtered translate drops session.created");
  const idle = replay.translator.translate(DIRECTORY, { type: "session.idle", properties: { sessionID: SES } }, onlyIdle);
  check(idle.length === 1 && idle[0]!.type === "session.idle", "filtered translate keeps session.idle");
  for (const frame of idle) assertMatchesV2Event(frame);
  // The dropped session.created still consumed seq 1, so the next durable event is seq 2.
  const next = replay.translator.translate(DIRECTORY, { type: "session.viewed", properties: { sessionID: SES, idle: 1 } });
  check(next[0]?.durable?.seq === 2, "filtered output still advanced durable seq");
}

// ---------------------------------------------------------------------
// Test 5: dangling tools on idle/abort
// ---------------------------------------------------------------------

function testDanglingTools(): void {
  const replay = createReplay();
  send(replay, { type: "session.created", properties: { info: sessionInfo() } });
  send(replay, statusEvent({ type: "busy" }));
  send(replay, { type: "message.updated", properties: { info: assistantInfo(MSG_ASST) } });
  send(
    replay,
    partEvent(
      toolPart("call_spin", {
        status: "running",
        input: { path: "/tmp/spin" },
        time: { start: tick() },
      }),
    ),
  );

  const idleFrames = send(replay, { type: "session.idle", properties: { sessionID: SES } });
  const failures = idleFrames.filter((frame) => frame.type === "session.tool.failed");
  check(failures.length === 1, "idle fails the dangling tool exactly once");
  check((failures[0]!.data as { id: string }).id === "call_spin", "failed frame names the dangling call");
  check(!idleFrames.some((frame) => frame.type === "session.tool.success"), "dangling tool never succeeds");

  const secondIdle = send(replay, { type: "session.idle", properties: { sessionID: SES } });
  check(
    !secondIdle.some((frame) => frame.type === "session.tool.failed"),
    "a second idle does not re-fail an already failed tool",
  );

  // Pending tool aborted before it ever ran: full lifecycle, then one failure.
  const abortReplay = createReplay();
  send(abortReplay, { type: "session.created", properties: { info: sessionInfo() } });
  send(abortReplay, { type: "message.updated", properties: { info: assistantInfo(MSG_ASST) } });
  send(abortReplay, partEvent(toolPart("call_pending", { status: "pending", input: {}, raw: '{"x":1}' })));
  const aborted = send(abortReplay, { type: "session.aborted", properties: { sessionID: SES } });
  const types = aborted.map((frame) => frame.type);
  check(types.includes("session.tool.input.ended"), "abort closes streaming input first");
  check(types.filter((type) => type === "session.tool.called").length === 1, "abort emits called once");
  check(types.filter((type) => type === "session.tool.failed").length === 1, "abort emits failed once");
  check(types.includes("session.execution.interrupted"), "abort emits execution.interrupted");

  // Abort after a successful tool must not add a failure.
  const doneReplay = createReplay();
  send(doneReplay, { type: "session.created", properties: { info: sessionInfo() } });
  send(doneReplay, { type: "message.updated", properties: { info: assistantInfo(MSG_ASST) } });
  send(
    doneReplay,
    partEvent(
      toolPart("call_done", {
        status: "completed",
        input: {},
        output: "ok",
        title: "Done",
        metadata: {},
        time: { start: tick(), end: tick() },
      }),
    ),
  );
  const afterDone = send(doneReplay, { type: "session.aborted", properties: { sessionID: SES } });
  check(!afterDone.some((frame) => frame.type === "session.tool.failed"), "completed tool is not failed on abort");
}

// ---------------------------------------------------------------------
// Test 6: error path + form fallback + empty session error
// ---------------------------------------------------------------------

function testErrorAndFallback(): void {
  const replay = createReplay();
  send(replay, { type: "session.created", properties: { info: sessionInfo() } });
  send(replay, statusEvent({ type: "busy" }));
  send(replay, { type: "message.updated", properties: { info: assistantInfo(MSG_ASST) } });
  send(
    replay,
    partEvent(
      toolPart("call_running", {
        status: "running",
        input: {},
        time: { start: tick() },
      }),
    ),
  );
  const frames = send(replay, {
    type: "session.error",
    properties: { sessionID: SES, error: { name: "APIError", data: { message: "rate limited" } } },
  });
  const stepFailed = frames.find((frame) => frame.type === "session.step.failed");
  const executionFailed = frames.find((frame) => frame.type === "session.execution.failed");
  check(stepFailed !== undefined, "error fails the active step");
  check(executionFailed !== undefined, "error fails the execution");
  check((stepFailed!.data as { error: { type: string } }).error.type === "APIError", "step.failed keeps the error type");
  check(
    (executionFailed!.data as { error: { message: string } }).error.message === "rate limited",
    "execution.failed keeps the error message",
  );
  check(frames.some((frame) => frame.type === "session.tool.failed"), "error fails dangling tools");
  const idle = send(replay, { type: "session.idle", properties: { sessionID: SES } });
  check(!idle.some((frame) => frame.type === "session.execution.succeeded"), "failed execution does not succeed on idle");
  check(idle.some((frame) => frame.type === "session.idle"), "idle still emitted after error");

  const empty = replay.translator.translate(DIRECTORY, { type: "session.error", properties: {} });
  check(empty.length === 0, "session.error without a session id emits nothing");

  // Without a FormBridge the fallback conversion must still be contract-valid.
  const fallbackReplay = createReplay();
  const request = questionRequest("que_fallback", [
    { question: "Free text?", header: "Text", options: [], custom: true },
    {
      question: "Pick one",
      header: "Pick",
      options: [{ label: "x", description: "" }],
    },
  ]);
  send(fallbackReplay, { type: "question.asked", properties: request });
  send(fallbackReplay, {
    type: "question.replied",
    properties: { sessionID: SES, requestID: request.id, answers: [["typed"], ["x"]] },
  });
  const created = fallbackReplay.frames.find((frame) => frame.type === "form.created");
  check(created !== undefined, "fallback form.created emitted");
  const formID = (created!.data as { form: { id: string } }).form.id;
  check(/^frm_/.test(formID), "fallback form id matches ^frm_");
  const replied = fallbackReplay.frames.find((frame) => frame.type === "form.replied");
  check(
    replied !== undefined && (replied.data as { id: string }).id === formID,
    "fallback reply references the created form",
  );
}

// ---------------------------------------------------------------------
// Test 7: lifecycle / compaction variants
// ---------------------------------------------------------------------

function testLifecycleVariants(): void {
  const replay = createReplay();
  send(replay, { type: "session.created", properties: { info: sessionInfo() } });
  send(replay, { type: "session.archived", properties: { sessionID: SES } });
  send(replay, { type: "session.unarchived", properties: { sessionID: SES } });
  send(replay, statusEvent({ type: "retry", attempt: 1, message: "rate limited", next: clock + 1000 }));
  send(replay, {
    type: "permission.asked",
    properties: { id: "per_0000000000000002", sessionID: SES, permission: "edit", patterns: ["/tmp/x"], metadata: {}, always: [] },
  });

  send(replay, { type: "session.compaction.started", properties: { sessionID: SES, reason: "auto" } });
  send(replay, { type: "session.compaction.delta", properties: { sessionID: SES, text: "partial" } });
  send(replay, {
    type: "session.compaction.failed",
    properties: { sessionID: SES, error: { type: "CompactionError", message: "no context" } },
  });

  send(replay, { type: "session.compaction.started", properties: { sessionID: SES, reason: "manual" } });
  send(replay, { type: "session.compaction.delta", properties: { sessionID: SES, text: "written" } });
  send(replay, { type: "session.compacted", properties: { sessionID: SES } });

  const types = replay.frames.map((frame) => frame.type);
  check(types.includes("session.archived"), "explicit archived event translated");
  check(types.includes("session.unarchived"), "explicit unarchived event translated");
  check(types.includes("session.status"), "retry status translated");
  check(types.includes("permission.asked"), "minimal permission translated");
  check(types.includes("session.compaction.failed"), "compaction.failed translated");
  const ended = replay.frames.filter((frame) => frame.type === "session.compaction.ended");
  check(ended.length === 1, "session.compacted closes the tracked compaction");
  check((ended[0]!.data as { text: string }).text === "written", "compaction.ended carries the accumulated text");
  check((ended[0]!.data as { reason: string }).reason === "manual", "compaction.ended keeps the tracked reason");
}

// ---------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------

function testPublicIdMapping(): void {
  console.log("\n— public session id mapping (client-supplied id) —");
  const internal = "ses_internal0000000000000000000001";
  const pub = "ses_client00000000000000000000002";
  const translator = new V2EventTranslator({
    now: () => tick(),
    eventID: () => `evt_${(++eventCounter).toString(16).padStart(8, "0")}`,
    publicId: (id: string) => (id === internal ? pub : undefined),
  });
  const framesOf = (event: V2TranslatorEvent): V2Envelope[] => translator.translate(DIRECTORY, event);
  // statusEvent() uses the fixed SES constant; build events for `internal` directly.
  const statusFrames = framesOf({
    type: "session.status",
    properties: { sessionID: internal, status: { type: "busy" } },
  });
  check(
    statusFrames.length > 0 && statusFrames.every((f) => (f.data as { sessionID?: string }).sessionID === pub),
    "session.status carries the public id",
  );
  const idleFrames = translator.translate(DIRECTORY, { type: "session.idle", properties: { sessionID: internal } });
  const idleStatus = idleFrames.find((f) => f.type === "session.idle");
  check(
    idleStatus !== undefined && (idleStatus.data as { sessionID?: string }).sessionID === pub,
    "session.idle carries the public id",
  );

  translator.translate(DIRECTORY, {
    type: "session.status",
    properties: { sessionID: internal, status: { type: "busy" } },
  });
  translator.translate(DIRECTORY, { type: "message.updated", properties: { info: { ...assistantInfo(MSG_ASST), sessionID: internal } } });
  const aborted = translator.translate(DIRECTORY, { type: "session.aborted", properties: { sessionID: internal, reason: "user" } });
  const interrupted = aborted.find((f) => f.type === "session.execution.interrupted");
  check(
    interrupted !== undefined &&
      (interrupted.data as { sessionID?: string }).sessionID === pub &&
      interrupted.durable?.aggregateID === pub,
    "execution.interrupted uses the public id for data and aggregate",
  );
  // Unknown ids pass through untouched.
  const untouched = translator.translate(DIRECTORY, {
    type: "session.status",
    properties: { sessionID: "ses_unknown", status: { type: "idle" } },
  });
  check(
    untouched.every((f) => (f.data as { sessionID?: string }).sessionID === "ses_unknown"),
    "unknown ids are passed through",
  );

  const asked = translator.translate(DIRECTORY, {
    type: "question.asked",
    properties: questionRequest(
      "que_public_1",
      [{ question: "Pick one", header: "Pick", options: [{ label: "A" }, { label: "B" }] }],
      internal,
    ),
  });
  const formFrame = asked.find((f) => f.type === "form.created");
  check(
    formFrame !== undefined &&
      ((formFrame.data as { form?: { sessionID?: string } }).form?.sessionID === pub),
    "form.created carries the public id inside the form",
  );
}

function main(): void {
  const replay = testCompleteReplay();
  testDurableVersions(replay);
  testDurableSequencing();
  testConnectedAndFiltering();
  testDanglingTools();
  testErrorAndFallback();
  testLifecycleVariants();
  testPublicIdMapping();
  console.log(
    `v26-track-b: ${checks} checks passed (${validatedFrames} frames validated, ${replay.frames.length} in the full replay)`,
  );
}

main();
