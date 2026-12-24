/**
 * Track C contract tests: Permission + Form (AskUser/Plan) + Blob/attachments
 * against the real OpenAPI 2.6.6 schemas, over real HTTP.
 *
 *   npx tsx contrib/v26-track-c.test.ts
 *
 * Everything runs through `createV2Router` + `createInteractiveRoutes` on a
 * real `http.Server` with a mock SessionManager and the real `FormBridge` /
 * `BlobStore`. Every JSON response body is validated with the contract
 * harness against the OpenAPI 2.6.6 component schemas (no loosening, no
 * skips). Errors from the other tracks are reported separately.
 */

import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import {
  assertDoesNotMatchSchema,
  assertMatchesSchema,
} from "./v26-contract-harness.js";
import { createV2Context, createV2Router, type V2Context } from "../src/v2/router.js";
import { directoryOf, type SessionManagerLike, type V2FileAttachment } from "../src/v2/types.js";
import { BlobError, BlobStore, MAX_BLOB_BYTES, sniffMime } from "../src/v2/blobs.js";
import { FormBridge, PLAN_APPROVAL_HEADER, formIdForRequestId } from "../src/v2/forms.js";
import { createInteractiveRoutes } from "../src/v2/routes-interactive.js";
import { PermissionStore } from "../src/permission-store.js";
import type { OCPermissionRequest, OCQuestionRequest } from "../src/types.js";

let failures = 0;
let checks = 0;

function ok(name: string, cond: boolean, detail = ""): void {
  checks++;
  if (cond) {
    console.log(`  ✅ ${name}`);
  } else {
    failures++;
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// ---------------------------------------------------------------------
// mock SessionManager + fixture data
// ---------------------------------------------------------------------

const DIRECTORY = "/home/u/proj";
const SES = "ses_abc123def4567890abc123def4567890";
const SES2 = "ses_22222222222222222222222222222222";
const OTHER_SES = "ses_ffffffffffffffffffffffffffffffff";

interface Recorded {
  permissionReplies: Array<{ requestId: string; reply: "once" | "always" | "reject" }>;
  questionReplies: Array<{ requestId: string; answers: string[][] }>;
  questionRejects: string[];
}

const state = {
  permissions: new Map<string, OCPermissionRequest>(),
  questions: new Map<string, OCQuestionRequest>(),
  recorded: {
    permissionReplies: [],
    questionReplies: [],
    questionRejects: [],
  } as Recorded,
};

function resetMocks(): void {
  state.permissions.clear();
  state.questions.clear();
  state.recorded.permissionReplies = [];
  state.recorded.questionReplies = [];
  state.recorded.questionRejects = [];
}

const MOCK_SESSIONS = {
  create: async () => ({}),
  list: () => [],
  listAll: () => [],
  get: (sessionId: string) =>
    sessionId === SES || sessionId === SES2
      ? {
          info: { id: sessionId, projectID: "proj", directory: DIRECTORY, title: "t", time: { created: 1, updated: 1 } },
          status: { type: "idle" },
          model: undefined,
          dormant: false,
        }
      : undefined,
  remove: async () => false,
  update: async () => undefined,
  messages: () => undefined,
  todos: () => undefined,
  statuses: () => ({}),
  abort: async () => false,
  setModel: async () => ({ providerID: "droid", modelID: "m" }),
  prompt: async () => undefined,
  compact: async () => undefined,
  fork: async () => ({}),
  waitForTurn: async () => undefined,
  pendingPermissions: () => [...state.permissions.values()],
  replyPermission: (requestId: string, reply: "once" | "always" | "reject") => {
    state.recorded.permissionReplies.push({ requestId, reply });
    return state.permissions.has(requestId);
  },
  pendingQuestions: () => [...state.questions.values()],
  replyQuestion: (requestId: string, answers: string[][]) => {
    state.recorded.questionReplies.push({ requestId, answers });
    return state.questions.has(requestId);
  },
  rejectQuestion: (requestId: string) => {
    state.recorded.questionRejects.push(requestId);
    return state.questions.has(requestId);
  },
} as unknown as SessionManagerLike;

const DROID_PERMISSION: OCPermissionRequest = {
  id: "per_1111",
  sessionID: SES,
  permission: "bash",
  patterns: ["/home/u/proj/**/*.sh"],
  metadata: { confirmationType: "bash", details: { command: "ls" } },
  always: [],
  tool: { messageID: "msg_1", callID: "call_1" },
};

const ALWAYS_PERMISSION: OCPermissionRequest = {
  id: "per_2222",
  sessionID: SES,
  permission: "edit",
  patterns: ["src/**"],
  metadata: {},
  always: ["src/**"],
};

const MULTI_QUESTION_REQUEST: OCQuestionRequest = {
  id: "que_4444",
  sessionID: SES,
  questions: [
    {
      question: "Deploy to production now?",
      header: "Deploy",
      options: [
        { label: "Yes, deploy", description: "Runs the release pipeline" },
        { label: "No, wait", description: "" },
      ],
      multiple: false,
      custom: true,
    },
    {
      question: "Which environments should be tagged?",
      header: "Tags",
      options: [
        { label: "staging", description: "" },
        { label: "production", description: "" },
        { label: "canary", description: "" },
      ],
      multiple: true,
      custom: true,
    },
  ],
};

const PLAN_REQUEST: OCQuestionRequest = {
  id: "que_5555",
  sessionID: SES,
  questions: [
    {
      question: "Refactor the auth module\n\n1. Extract token refresh\n2. Add tests",
      header: PLAN_APPROVAL_HEADER,
      options: [
        { label: "Proceed with plan", description: "" },
        { label: "Keep planning", description: "" },
      ],
      multiple: false,
      custom: false,
    },
  ],
};

// ---------------------------------------------------------------------
// HTTP plumbing (same pattern as contrib/v26-contract.ts)
// ---------------------------------------------------------------------

interface HttpResult {
  status: number;
  body: string;
  headers: Map<string, string>;
  bytes: Buffer;
}

function buildContext(blobs: BlobStore, permissions?: PermissionStore): V2Context {
  const ctx = createV2Context({
    defaultDirectory: DIRECTORY,
    serverUrl: "http://127.0.0.1:0",
    password: "", // this dev box has OPENCODE_SERVER_PASSWORD set; defeat it
    sessions: MOCK_SESSIONS,
    getCatalog: async () => ({ providers: [], defaults: {} }),
    forms: new FormBridge(MOCK_SESSIONS),
    blobs,
    ...(permissions !== undefined ? { permissions } : {}),
  });
  ctx.subRouters.push(createInteractiveRoutes(ctx));
  return ctx;
}

async function serve(ctx: V2Context): Promise<Server> {
  const router = createV2Router(ctx);
  const server = createServer((req: IncomingMessage, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    void router.handle(req, res, url, path, req.method ?? "GET", directoryOf(url, req, ctx.defaultDirectory));
  });
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  return server;
}

async function stop(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
}

async function request(
  server: Server,
  path: string,
  opts: { method?: string; body?: string | Uint8Array; headers?: Record<string, string> } = {},
): Promise<HttpResult> {
  const addr = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: opts.method ?? "GET",
    headers: opts.headers,
    body: opts.body,
  });
  const headers = new Map<string, string>();
  res.headers.forEach((v, k) => headers.set(k, v));
  const bytes = Buffer.from(await res.arrayBuffer());
  return { status: res.status, body: bytes.toString("utf8"), headers, bytes };
}

function jsonOf(r: HttpResult): any {
  return JSON.parse(r.body);
}

/** Assert a value validates against the named schema; for HttpResults the
 * body is parsed first (only when no explicit target is given). */
function expectSchema(name: string, r: HttpResult, data?: unknown): any {
  const target = data === undefined ? JSON.parse(r.body) : data;
  try {
    assertMatchesSchema(name, target);
    ok(`response validates ${name}`, true);
  } catch (err) {
    ok(`response validates ${name}`, false, err instanceof Error ? err.message.slice(0, 400) : String(err));
  }
  return target;
}

// ---------------------------------------------------------------------
// 1. Permission routes
// ---------------------------------------------------------------------

async function testPermissions(server: Server): Promise<void> {
  console.log("\n— Permission routes —");

  const listed = await request(server, "/api/permission/request");
  ok("GET /api/permission/request → 200", listed.status === 200, `${listed.status} ${listed.body.slice(0, 120)}`);
  const listedBody = jsonOf(listed);
  const first = listedBody.data?.[0];
  expectSchema("Permission.Request", listed, first);
  ok("pending list carries location.directory", listedBody.location?.directory === DIRECTORY, JSON.stringify(listedBody.location));
  ok("permission → action mapping", first?.action === "bash", JSON.stringify(first));
  ok("patterns → resources mapping", Array.isArray(first?.resources) && first.resources[0].includes("*.sh"));
  ok("tool → source mapping", first?.source?.type === "tool" && first?.source?.id === "call_1");
  ok("empty always → no save", first?.save === undefined, JSON.stringify(first?.save));
  ok("non-empty always → save", (listedBody.data as any[]).some((p) => Array.isArray(p.save) && p.save.includes("src/**")));
  // The session id pattern must hold for Rune's deserializer.
  assertDoesNotMatchSchema("Permission.Request", { ...first, sessionID: "not-ses" }, "sessionID must match ^ses");
  ok("Session.ID pattern enforced on Permission.Request", true);

  const perSession = await request(server, `/api/session/${SES}/permission`);
  ok("GET /api/session/:id/permission → 200", perSession.status === 200, `${perSession.status}`);
  const perSessionBody = jsonOf(perSession);
  expectSchema("Permission.Request", perSession, perSessionBody.data?.[0]);
  ok("session filter only returns that session's requests", perSessionBody.data.every((p: any) => p.sessionID === SES) && perSessionBody.data.length === 2);

  const noSession = await request(server, `/api/session/${OTHER_SES}/permission`);
  ok("GET permission of unknown session → 404", noSession.status === 404, `${noSession.status}`);
  expectSchema("SessionNotFoundErrorEncoded", noSession);

  const one = await request(server, `/api/session/${SES}/permission/per_1111`);
  ok("GET single permission → 200", one.status === 200, `${one.status}`);
  expectSchema("Permission.Request", one, jsonOf(one).data);
  ok("single lookup returns the exact request", jsonOf(one).data.id === "per_1111");

  const foreign = await request(server, `/api/session/${OTHER_SES}/permission/per_1111`);
  ok("foreign session lookup → 404 PermissionNotFoundError", foreign.status === 404, `${foreign.status}`);
  expectSchema("PermissionNotFoundErrorEncoded", foreign);

  const unknown = await request(server, `/api/session/${SES}/permission/per_nope`);
  ok("unknown permission → 404 PermissionNotFoundError", unknown.status === 404, `${unknown.status}`);
  expectSchema("PermissionNotFoundErrorEncoded", unknown);

  console.log("  — reply: decision first, legacy reply fallback —");
  resetReplies();
  const once = await request(server, `/api/session/${SES}/permission/per_1111/reply`, {
    method: "POST",
    body: JSON.stringify({ decision: "once" }),
  });
  ok("reply with decision → 204", once.status === 204, `${once.status} ${once.body.slice(0, 120)}`);
  ok("reply recorded once", state.recorded.permissionReplies.length === 1 && state.recorded.permissionReplies[0]?.reply === "once");

  const legacy = await request(server, `/api/session/${SES}/permission/per_2222/reply`, {
    method: "POST",
    body: JSON.stringify({ reply: "always" }),
  });
  ok("legacy reply field accepted → 204", legacy.status === 204, `${legacy.status}`);
  ok("legacy reply mapped to always", state.recorded.permissionReplies.at(-1)?.reply === "always");

  const bad = await request(server, `/api/session/${SES}/permission/per_1111/reply`, {
    method: "POST",
    body: JSON.stringify({ decision: "sure" }),
  });
  ok("invalid decision → 400", bad.status === 400, `${bad.status}`);
  expectSchema("InvalidRequestErrorEncoded", bad);

  const unknownReply = await request(server, `/api/session/${SES}/permission/per_nope/reply`, {
    method: "POST",
    body: JSON.stringify({ decision: "once" }),
  });
  ok("reply to unknown request → 404", unknownReply.status === 404, `${unknownReply.status}`);
  expectSchema("PermissionNotFoundErrorEncoded", unknownReply);

  console.log("  — API-created permission asks —");
  const created = await request(server, `/api/session/${SES}/permission`, {
    method: "POST",
    body: JSON.stringify({ action: "web-fetch", resources: ["https://example.com"] }),
  });
  ok("POST /api/session/:id/permission → 200", created.status === 200, `${created.status} ${created.body.slice(0, 160)}`);
  const createdBody = jsonOf(created);
  ok("create returns { id, effect: ask }", typeof createdBody.data?.id === "string" && createdBody.data.id.startsWith("per") && createdBody.data.effect === "ask", created.body.slice(0, 160));

  const afterCreate = jsonOf(await request(server, `/api/session/${SES}/permission`));
  ok("created ask shows up in the session list", afterCreate.data.some((p: any) => p.id === createdBody.data.id));

  const createdReply = await request(server, `/api/session/${SES}/permission/${createdBody.data.id}/reply`, {
    method: "POST",
    body: JSON.stringify({ decision: "reject" }),
  });
  ok("reply to created ask → 204", createdReply.status === 204, `${createdReply.status}`);
  const afterReply = jsonOf(await request(server, `/api/session/${SES}/permission`));
  ok("created ask removed after reply", !afterReply.data.some((p: any) => p.id === createdBody.data.id));

  const badCreate = await request(server, `/api/session/${SES}/permission`, {
    method: "POST",
    body: JSON.stringify({ resources: ["x"] }),
  });
  ok("create without action → 400", badCreate.status === 400, `${badCreate.status}`);
  expectSchema("InvalidRequestErrorEncoded", badCreate);

  console.log("  — saved permissions —");
  const saved = await request(server, "/api/permission/saved");
  ok("GET /api/permission/saved → { data: [] }", saved.status === 200 && jsonOf(saved).data.length === 0, saved.body.slice(0, 120));

  const savedPatch = await request(server, "/api/permission/saved/psv_1", {
    method: "PATCH",
    body: JSON.stringify({ action: "bash" }),
  });
  ok("PATCH saved → 404 PermissionSavedNotFoundError", savedPatch.status === 404, `${savedPatch.status}`);
  expectSchema("PermissionSavedNotFoundErrorEncoded", savedPatch);

  const savedDelete = await request(server, "/api/permission/saved/psv_1", { method: "DELETE" });
  ok("DELETE saved → 204", savedDelete.status === 204, `${savedDelete.status}`);
}

function resetReplies(): void {
  state.recorded.permissionReplies = [];
  state.recorded.questionReplies = [];
  state.recorded.questionRejects = [];
}

// ---------------------------------------------------------------------
// 2. Form routes (multi-question single+multiselect roundtrip, plan card)
// ---------------------------------------------------------------------

const CODENAME_REQUEST_WITH_ID = (id: string): OCQuestionRequest => ({
  id,
  sessionID: SES,
  questions: [
    {
      question: "What is the release codename?",
      header: "Codename",
      options: [{ label: "aurora", description: "" }],
      multiple: false,
      custom: true,
    },
  ],
});
const CODENAME_REQUEST = CODENAME_REQUEST_WITH_ID("que_6666");

function seedQuestion(request: OCQuestionRequest): string {
  state.questions.set(request.id, request);
  return formIdForRequestId(request.id);
}

async function testForms(server: Server, ctx: V2Context): Promise<void> {
  console.log("\n— Form routes (AskUser + plan approval) —");

  const formID = seedQuestion(MULTI_QUESTION_REQUEST);
  const planID = seedQuestion(PLAN_REQUEST);
  ctx.forms.toForm(MULTI_QUESTION_REQUEST, DIRECTORY);
  ctx.forms.toForm(PLAN_REQUEST, DIRECTORY);

  // Conversion invariants (unit level).
  const form = ctx.forms.get(formID)!;
  expectSchema("Form.Info", { status: 200, body: "" } as HttpResult, form);
  ok("frm id derived from que id", formID === "frm_4444", formID);
  ok("form sessionID preserved", form.sessionID === SES);
  ok("single-select → StringField with options", form.fields[0]?.type === "string" && (form.fields[0] as any).options?.length === 2, JSON.stringify(form.fields[0]));
  ok("multiselect → MultiselectField", form.fields[1]?.type === "multiselect", JSON.stringify(form.fields[1]));
  ok("custom defaults to true", (form.fields[0] as any).custom === true && (form.fields[1] as any).custom === true);
  ok("field titles come from headers", form.fields[0]?.title === "Deploy" && form.fields[1]?.title === "Tags");
  ok("field descriptions carry the question", form.fields[0]?.description === "Deploy to production now?");

  const dup = ctx.forms.toForm(MULTI_QUESTION_REQUEST, DIRECTORY);
  ok("toForm is idempotent (no duplicate registration)", dup.id === formID && ctx.forms.list().length === 2, `${ctx.forms.list().length}`);

  const listRes = await request(server, "/api/form");
  ok("GET /api/form → 200", listRes.status === 200, `${listRes.status}`);
  const listBody = jsonOf(listRes);
  ok("form list carries location", listBody.location?.directory === DIRECTORY);
  expectSchema("Form.Info", listRes, listBody.data[0]);
  ok("form list contains both forms", listBody.data.length === 2, `${listBody.data.length}`);

  const perSession = await request(server, `/api/session/${SES}/form`);
  ok("GET /api/session/:id/form → 200", perSession.status === 200, `${perSession.status}`);
  ok("session form list filtered", jsonOf(perSession).data.length === 2);
  expectSchema("Form.Info", perSession, jsonOf(perSession).data[0]);

  const other = await request(server, `/api/session/${SES2}/form`);
  ok("other session has no forms", other.status === 200 && jsonOf(other).data.length === 0, `${other.status} ${other.body.slice(0, 120)}`);

  const detailRes = await request(server, `/api/session/${SES}/form/${formID}`);
  ok("GET single form → 200", detailRes.status === 200, `${detailRes.status} ${detailRes.body.slice(0, 200)}`);
  const detail = jsonOf(detailRes);
  expectSchema("Form.Detail", detailRes, detail.data);
  ok("detail state is pending", detail.data.state?.status === "pending");

  const notMine = await request(server, `/api/session/${OTHER_SES}/form/${formID}`);
  ok("form of another session → 404", notMine.status === 404, `${notMine.status}`);
  expectSchema("FormNotFoundErrorEncoded", notMine);

  console.log("  — answer roundtrip —");
  resetReplies();
  const reply = await request(server, `/api/session/${SES}/form/${formID}/reply`, {
    method: "POST",
    body: JSON.stringify({ answer: { q_0: "Yes, deploy", q_1: ["staging", "canary"] } }),
  });
  ok("multi-question reply → 204", reply.status === 204, `${reply.status} ${reply.body.slice(0, 160)}`);
  ok("answers restored losslessly as string[][]", JSON.stringify(state.recorded.questionReplies.at(-1)?.answers) === JSON.stringify([["Yes, deploy"], ["staging", "canary"]]), JSON.stringify(state.recorded.questionReplies));
  ok("reply routed to the original request id", state.recorded.questionReplies.at(-1)?.requestId === "que_4444");

  const gone = await request(server, `/api/session/${SES}/form/${formID}`);
  ok("answered form is no longer listed → 404", gone.status === 404, `${gone.status}`);
  expectSchema("FormNotFoundErrorEncoded", gone);

  const repeat = await request(server, `/api/session/${SES}/form/${formID}/reply`, {
    method: "POST",
    body: JSON.stringify({ answer: { q_0: "Yes, deploy" } }),
  });
  ok("repeated reply → 404 (no double answer)", repeat.status === 404, `${repeat.status}`);
  expectSchema("FormNotFoundErrorEncoded", repeat);

  console.log("  — custom answers / free text —");
  const customFormID = seedQuestion(CODENAME_REQUEST);
  ctx.forms.toForm(CODENAME_REQUEST, DIRECTORY);
  resetReplies();
  const custom = await request(server, `/api/session/${SES}/form/${customFormID}/reply`, {
    method: "POST",
    body: JSON.stringify({ answer: { q_0: "blue-whale" } }),
  });
  ok("custom free-text answer → 204", custom.status === 204, `${custom.status}`);
  ok("custom answer passed through verbatim", JSON.stringify(state.recorded.questionReplies.at(-1)?.answers) === JSON.stringify([["blue-whale"]]));

  const typedFormID = seedQuestion(CODENAME_REQUEST);
  ctx.forms.toForm(CODENAME_REQUEST, DIRECTORY);
  resetReplies();
  const typed = await request(server, `/api/session/${SES}/form/${typedFormID}/reply`, {
    method: "POST",
    body: JSON.stringify({ answer: { q_0: 7 } }),
  });
  ok("numeric answer coerced → 204", typed.status === 204 && JSON.stringify(state.recorded.questionReplies.at(-1)?.answers) === JSON.stringify([["7"]]), `${typed.status}`);

  const badMultiFormID = seedQuestion(CODENAME_REQUEST_WITH_ID("que_6667"));
  ctx.forms.toForm(CODENAME_REQUEST_WITH_ID("que_6667"), DIRECTORY);
  const badMulti = await request(server, `/api/session/${SES}/form/${badMultiFormID}/reply`, {
    method: "POST",
    body: JSON.stringify({ answer: { q_0: ["not", "for", "single"] } }),
  });
  ok("array answer to string field → 400 FormInvalidAnswerError", badMulti.status === 400, `${badMulti.status}`);
  expectSchema("FormInvalidAnswerErrorEncoded", badMulti);

  const noAnswerFormID = seedQuestion(CODENAME_REQUEST_WITH_ID("que_6668"));
  ctx.forms.toForm(CODENAME_REQUEST_WITH_ID("que_6668"), DIRECTORY);
  const noAnswer = await request(server, `/api/session/${SES}/form/${noAnswerFormID}/reply`, {
    method: "POST",
    body: JSON.stringify({ wrong: true }),
  });
  ok("missing answer key → 400 InvalidRequestError", noAnswer.status === 400, `${noAnswer.status}`);
  expectSchema("InvalidRequestErrorEncoded", noAnswer);

  console.log("  — plan approval card —");
  const planForm = ctx.forms.get(planID)!;
  expectSchema("Form.Info", { status: 200, body: "" } as HttpResult, planForm);
  ok("plan card title is Plan approval", planForm.title === PLAN_APPROVAL_HEADER, planForm.title);
  const planField = planForm.fields[0] as any;
  ok("plan card is a single-select without custom entry", planField.type === "string" && planField.custom === false && planField.options.length === 2, JSON.stringify(planField));
  ok("plan card description carries the plan text", planField.description.startsWith("Refactor the auth module"));

  resetReplies();
  const planReply = await request(server, `/api/session/${SES}/form/${planID}/reply`, {
    method: "POST",
    body: JSON.stringify({ answer: { q_0: "Proceed with plan" } }),
  });
  ok("plan approval reply → 204", planReply.status === 204, `${planReply.status}`);
  ok("plan choice restored as the option label", JSON.stringify(state.recorded.questionReplies.at(-1)?.answers) === JSON.stringify([["Proceed with plan"]]));

  console.log("  — cancel —");
  // Session filtering: a form belonging to another managed session stays out.
  const ses2FormID = formIdForRequestId("que_8888");
  ctx.forms.toForm(
    {
      id: "que_8888",
      sessionID: SES2,
      questions: [{ question: "q", header: "Q", options: [], multiple: false, custom: true }],
    },
    DIRECTORY,
  );
  const ses2List = jsonOf(await request(server, `/api/session/${SES2}/form`));
  ok("forms are filtered per session", ses2List.data.length === 1 && ses2List.data[0].id === ses2FormID && ses2List.data[0].sessionID === SES2, JSON.stringify(ses2List).slice(0, 200));
  ctx.forms.cancel(ses2FormID);
  const cancelRequest: OCQuestionRequest = {
    id: "que_7777",
    sessionID: SES,
    questions: [{ question: "Cancel me", header: "Cancel", options: [], multiple: false, custom: true }],
  };
  const cancelFormID = seedQuestion(cancelRequest);
  ctx.forms.toForm(cancelRequest, DIRECTORY);
  resetReplies();
  const cancel = await request(server, `/api/session/${SES}/form/${cancelFormID}`, { method: "DELETE" });
  ok("DELETE form → 204", cancel.status === 204, `${cancel.status}`);
  ok("cancel routed to rejectQuestion", state.recorded.questionRejects.includes("que_7777"));
  const cancelled = await request(server, `/api/session/${SES}/form/${cancelFormID}`, { method: "DELETE" });
  ok("repeated cancel → 404", cancelled.status === 404, `${cancelled.status}`);
  expectSchema("FormNotFoundErrorEncoded", cancelled);

  const unknownFormReply = await request(server, `/api/session/${SES}/form/frm_doesnotexist/reply`, {
    method: "POST",
    body: JSON.stringify({ answer: { q_0: "x" } }),
  });
  ok("reply to never-seen form → 404", unknownFormReply.status === 404, `${unknownFormReply.status}`);
  expectSchema("FormNotFoundErrorEncoded", unknownFormReply);

  const unknownSessionForms = await request(server, `/api/session/${OTHER_SES}/form/frm_4444`);
  ok("form lookup with wrong session → 404", unknownSessionForms.status === 404, `${unknownSessionForms.status}`);
}

// ---------------------------------------------------------------------
// 3. Blob routes + persistence
// ---------------------------------------------------------------------

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(16, 7),
]);
const TEXT_BYTES = Buffer.from("hello blob store");

async function testBlobs(server: Server, root: string): Promise<string> {
  console.log("\n— Blob routes —");

  const created = await request(
    server,
    `/api/experimental/blob?name=${encodeURIComponent("logo.png")}&sessionID=${SES}`,
    { method: "POST", body: PNG_BYTES, headers: { "Content-Type": "application/octet-stream" } },
  );
  ok("POST blob (binary) → 200", created.status === 200, `${created.status} ${created.body.slice(0, 160)}`);
  const blob = jsonOf(created).data;
  expectSchema("Blob.Info", created, blob);
  ok("sniffed image/png from magic bytes", blob.mime === "image/png" && blob.type === "image", JSON.stringify(blob));
  ok("blob id matches the OpenAPI pattern", /^blob_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(blob.id), blob.id);
  ok("blob name/sessionID stored", blob.name === "logo.png" && blob.sessionID === SES);
  ok("bytes recorded", blob.bytes === PNG_BYTES.length);

  const textBlobRes = await request(server, "/api/experimental/blob", {
    method: "POST",
    body: TEXT_BYTES,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
  ok("POST text blob → 200", textBlobRes.status === 200, `${textBlobRes.status}`);
  const textBlob = jsonOf(textBlobRes).data;
  expectSchema("Blob.Info", textBlobRes, textBlob);
  ok("content-type hint wins over sniffing", textBlob.mime === "text/plain" && textBlob.type === "file", JSON.stringify(textBlob));

  const listRes = await request(server, "/api/experimental/blob");
  ok("GET blob list → 200", listRes.status === 200, `${listRes.status}`);
  const listBody = expectSchema("Blob.ListResponse", listRes);
  ok("list is newest first", listBody.data[0].id === textBlob.id, JSON.stringify(listBody.data.map((b: any) => b.id)));
  ok("cursor object present", listBody.cursor?.previous === null);

  const filtered = await request(server, `/api/experimental/blob?sessionID=${SES}`);
  ok("sessionID filter", jsonOf(filtered).data.length === 1 && jsonOf(filtered).data[0].id === blob.id, filtered.body.slice(0, 200));

  const byMime = await request(server, "/api/experimental/blob?mime=image/");
  ok("mime prefix filter", jsonOf(byMime).data.length === 1 && jsonOf(byMime).data[0].mime === "image/png", byMime.body.slice(0, 200));

  const one = await request(server, "/api/experimental/blob?limit=1");
  const oneBody = jsonOf(one);
  ok("limit=1 page", oneBody.data.length === 1, JSON.stringify(oneBody));
  const nextCursor = oneBody.cursor?.next;
  ok("truncated page has cursor.next", typeof nextCursor === "string", JSON.stringify(oneBody.cursor));
  const page2 = await request(server, `/api/experimental/blob?limit=1&cursor=${encodeURIComponent(nextCursor)}`);
  const page2Body = jsonOf(page2);
  ok("cursor advances to the next page", page2Body.data[0]?.id !== oneBody.data[0]?.id && page2Body.data.length === 1, JSON.stringify(page2Body));
  ok("paged response validates", (() => { try { assertMatchesSchema("Blob.ListResponse", page2Body); return true; } catch { return false; } })());

  const badLimit = await request(server, "/api/experimental/blob?limit=zzz");
  ok("invalid limit → 400", badLimit.status === 400, `${badLimit.status}`);
  expectSchema("InvalidRequestErrorEncoded", badLimit);

  const got = await request(server, `/api/experimental/blob/${blob.id}`);
  ok("GET blob info → 200", got.status === 200, `${got.status}`);
  expectSchema("Blob.Info", got, jsonOf(got).data);

  const missing = await request(server, "/api/experimental/blob/blob_000000000000AAAAAAAAAAAAAA");
  ok("unknown blob → 404 BlobNotFoundError", missing.status === 404, `${missing.status}`);
  expectSchema("BlobNotFoundErrorEncoded", missing);

  const escape = await request(server, `/api/experimental/blob/${encodeURIComponent("blob_../../etc/passwd")}`);
  ok("path traversal blob id → 404 (no escape)", escape.status === 404, `${escape.status} ${escape.body.slice(0, 120)}`);

  const content = await request(server, `/api/experimental/blob/${blob.id}/content`);
  ok("GET content → raw bytes", content.status === 200 && content.bytes.equals(PNG_BYTES), `${content.status}`);
  ok("content-type is the stored mime", content.headers.get("content-type") === "image/png", content.headers.get("content-type") ?? "");
  const etag = content.headers.get("etag");
  ok("ETag present", typeof etag === "string" && etag.length > 4, String(etag));

  const ranged = await request(server, `/api/experimental/blob/${blob.id}/content`, {
    headers: { Range: "bytes=0-3" },
  });
  ok("single Range → 206", ranged.status === 206 && ranged.bytes.equals(PNG_BYTES.subarray(0, 4)), `${ranged.status}`);
  ok("Content-Range header correct", ranged.headers.get("content-range") === `bytes 0-3/${PNG_BYTES.length}`, ranged.headers.get("content-range") ?? "");

  const notModified = await request(server, `/api/experimental/blob/${blob.id}/content`, {
    headers: { "If-None-Match": etag ?? "" },
  });
  ok("If-None-Match → 304", notModified.status === 304, `${notModified.status}`);

  const renamed = await request(server, `/api/experimental/blob/${blob.id}`, {
    method: "PATCH",
    body: JSON.stringify({ name: "renamed.png", metadata: { origin: "test" } }),
  });
  ok("PATCH blob → 200", renamed.status === 200, `${renamed.status} ${renamed.body.slice(0, 160)}`);
  const renamedBody = jsonOf(renamed);
  expectSchema("Blob.Info", renamed, renamedBody.data);
  ok("name/metadata updated", renamedBody.data.name === "renamed.png" && renamedBody.data.metadata?.origin === "test");

  const badPatch = await request(server, `/api/experimental/blob/${blob.id}`, {
    method: "PATCH",
    body: JSON.stringify({ name: 42 }),
  });
  ok("PATCH with non-string name → 400", badPatch.status === 400, `${badPatch.status}`);
  expectSchema("InvalidRequestErrorEncoded", badPatch);

  const oversized = await request(server, "/api/experimental/blob", {
    method: "POST",
    body: Buffer.alloc(MAX_BLOB_BYTES + 1, 1),
  });
  ok("upload over 20 MB → 400", oversized.status === 400, `${oversized.status} ${oversized.body.slice(0, 120)}`);
  expectSchema("InvalidRequestErrorEncoded", oversized);

  const badSession = await request(server, "/api/experimental/blob?sessionID=ses_unknown", {
    method: "POST",
    body: TEXT_BYTES,
  });
  ok("upload with unknown sessionID → 404", badSession.status === 404, `${badSession.status}`);
  expectSchema("SessionNotFoundErrorEncoded", badSession);

  const deleted = await request(server, `/api/experimental/blob/${textBlob.id}`, { method: "DELETE" });
  ok("DELETE blob → 204", deleted.status === 204, `${deleted.status}`);
  const gone = await request(server, `/api/experimental/blob/${textBlob.id}`);
  ok("deleted blob → 404", gone.status === 404, `${gone.status}`);
  const goneContent = await request(server, `/api/experimental/blob/${textBlob.id}/content`);
  ok("deleted blob content → 404", goneContent.status === 404, `${goneContent.status}`);
  const deleteAgain = await request(server, `/api/experimental/blob/${textBlob.id}`, { method: "DELETE" });
  ok("repeated delete → 404", deleteAgain.status === 404, `${deleteAgain.status}`);
  expectSchema("BlobNotFoundErrorEncoded", deleteAgain);

  // Persistence: a fresh store over the same root sees the remaining blob.
  const reopened = new BlobStore({ root });
  const persisted = reopened.list().find((b) => b.id === blob.id);
  ok("restart: blob metadata persisted", persisted !== undefined && persisted.name === "renamed.png", JSON.stringify(reopened.list()));
  ok("restart: blob bytes readable", reopened.read(blob.id)?.equals(PNG_BYTES) === true);

  // Symlink inside the store must never be followed.
  const linkTargetId = "blob_000000000000bbbbbbbbbbbbbbbb";
  try {
    symlinkSync(join(root, `${blob.id}.json`), join(root, `${linkTargetId}.json`));
  } catch {
    /* filesystem without symlinks — skip */
  }
  const viaLink = reopened.get(linkTargetId);
  ok("symlinked store entry ignored", viaLink === undefined, JSON.stringify(viaLink));

  return blob.id as string;
}

// ---------------------------------------------------------------------
// 4. resolveAttachments (data:, file: + slices, blob refs, safety)
// ---------------------------------------------------------------------

async function testResolveAttachments(): Promise<void> {
  console.log("\n— resolveAttachments —");
  const root = mkdtempSync(join(tmpdir(), "ocdroid-blobs-"));
  const work = mkdtempSync(join(tmpdir(), "ocdroid-work-"));
  try {
    const notes = join(work, "notes.txt");
    writeFileSync(notes, ["line1", "line2", "line3", "line4", "line5"].join("\n"), "utf8");
    const binary = join(work, "logo.bin");
    writeFileSync(binary, PNG_BYTES);
    mkdirSync(join(work, "sub"));
    writeFileSync(join(work, "sub", "inner.md"), "# inner\n", "utf8");

    const store = new BlobStore({ root });
    const uploaded = await store.put("greeting.txt", TEXT_BYTES, undefined, "text/plain");

    const dataUrl = `data:image/png;base64,${PNG_BYTES.toString("base64")}`;
    const files: V2FileAttachment[] = [
      { uri: dataUrl, name: "pasted.png" },
      { uri: pathToFileURL(notes).href },
      { uri: `${pathToFileURL(notes).href}?start=2&end=3`, name: "notes.txt" },
      { uri: `blob://${uploaded.id}` },
      { uri: uploaded.id },
    ];
    const resolved = await store.resolveAttachments(files, work);
    ok("all five attachments resolved", resolved.length === 5, JSON.stringify(resolved.map((r) => r.mime)));

    const [data, plain, sliced, viaRef, viaBare] = resolved;
    ok("data: URL passes through with its mime", data!.mime === "image/png" && data!.url === dataUrl && data!.filename === "pasted.png", JSON.stringify(data));
    ok("file: URL passes through as file://", plain!.mime === "text/plain" && plain!.url === `file://${notes}` && plain!.filename === "notes.txt", JSON.stringify(plain));
    ok("file: ?start=&end= slice content", sliced!.url.startsWith("data:text/plain;base64,") && Buffer.from(sliced!.url.split(",")[1]!, "base64").toString("utf8") === "line2\nline3", JSON.stringify(sliced));
    ok("blob:// ref resolves to a data URL", viaRef!.mime === "text/plain" && Buffer.from(viaRef!.url.split(",")[1]!, "base64").equals(TEXT_BYTES), JSON.stringify(viaRef));
    ok("bare blob id resolves too", viaBare!.url === viaRef!.url && viaBare!.filename === "greeting.txt", JSON.stringify(viaBare));

    // Sub-directory attachments stay inside the boundary.
    const inner = await store.resolveAttachments([{ uri: pathToFileURL(join(work, "sub", "inner.md")).href }], work);
    ok("file in a subdirectory resolves", inner.length === 1 && inner[0]!.mime === "text/markdown", JSON.stringify(inner));

    // Safety rejections.
    const outside = pathToFileURL("/etc/hostname").href;
    await expectReject(store, [{ uri: outside }], work, "outside-directory");
    // `new URL` normalises ".." segments: file://<work>/sub/../../etc/hostname
    // resolves to /etc/hostname, outside the workspace → rejected.
    await expectReject(store, [{ uri: `file://${work}/sub/../../etc/hostname` }], work, "outside-directory (.. normalised)");
    const link = join(work, "sneaky.txt");
    try {
      symlinkSync("/etc/hostname", link);
      await expectReject(store, [{ uri: pathToFileURL(link).href }], work, "outside-directory (symlink)");
    } catch {
      /* symlink unsupported — skip */
    }
    await expectReject(store, [{ uri: `data:image/png;base64,${Buffer.alloc(MAX_BLOB_BYTES + 1, 2).toString("base64")}` }], work, "too-large (data URL)");
    await expectReject(store, [{ uri: "ftp://example.com/file.txt" }], work, "unsupported scheme");
    await expectReject(store, [{ uri: pathToFileURL(work).href }], work, "directory attachment");
    await expectReject(store, [{ uri: `${pathToFileURL(notes).href}?start=9&end=2` }], work, "inverted slice");
    await expectReject(store, [{ uri: `${pathToFileURL(notes).href}?start=abc` }], work, "non-numeric slice");
    await expectReject(store, [{ uri: "blob:bogus" }], work, "malformed blob ref");
    await expectReject(store, [{ uri: "blob://blob_000000000000AAAAAAAAAAAAAA" }], work, "missing blob ref");

    // Sniffer sanity.
    ok("sniffMime: PNG", sniffMime(PNG_BYTES) === "image/png");
    ok("sniffMime: pdf", sniffMime(Buffer.from("%PDF-1.7 fake"), "x.pdf") === "application/pdf");
    ok("sniffMime: fallback", sniffMime(TEXT_BYTES, "x.unknownext") === "application/octet-stream");

    // BlobStore unit: over-limit put throws the typed error.
    let threw: string | undefined;
    try {
      await new BlobStore({ root }).put("big.bin", Buffer.alloc(MAX_BLOB_BYTES + 1, 3));
    } catch (err) {
      threw = err instanceof BlobError ? err.kind : undefined;
    }
    ok("BlobStore.put over 20 MB throws BlobError(too-large)", threw === "too-large", String(threw));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
}

async function expectReject(
  store: BlobStore,
  files: V2FileAttachment[],
  directory: string,
  why: string,
): Promise<void> {
  try {
    await store.resolveAttachments(files, directory);
    ok(`rejects: ${why}`, false, "resolveAttachments unexpectedly succeeded");
  } catch (err) {
    ok(`rejects: ${why}`, err instanceof BlobError, err instanceof Error ? err.message.slice(0, 140) : String(err));
  }
}

async function testSavedPermissionsWithStore(): Promise<void> {
  console.log("\n— Saved permissions (real PermissionStore) —");
  const stateDir = mkdtempSync(join(tmpdir(), "ocdroid-saved-perms-"));
  const blobRoot = mkdtempSync(join(tmpdir(), "ocdroid-saved-perms-blobs-"));
  let server: Server | undefined;
  try {
    const permissions = new PermissionStore(stateDir);
    const projectID = resolve(DIRECTORY);
    const seeded = permissions.add({ projectID, action: "bash", resource: "/home/u/proj/**/*.sh" });

    const blobs = new BlobStore({ root: blobRoot });
    const ctx = buildContext(blobs, permissions);
    server = await serve(ctx);

    const listed = await request(server, "/api/permission/saved");
    ok("GET /api/permission/saved (default projectID) → 200", listed.status === 200, `${listed.status} ${listed.body.slice(0, 200)}`);
    const listedBody = jsonOf(listed);
    ok("saved list returns seeded entry", Array.isArray(listedBody.data) && listedBody.data.length === 1, JSON.stringify(listedBody.data?.length));
    for (const item of listedBody.data as unknown[]) {
      expectSchema("PermissionSaved.Info", listed, item);
    }
    const foundSeed = (listedBody.data as any[]).find((p) => p.id === seeded.id);
    ok("default projectID resolves to request directory", foundSeed?.projectID === projectID && foundSeed?.action === "bash", JSON.stringify(foundSeed));

    const listedByProject = await request(server, `/api/permission/saved?projectID=${encodeURIComponent(projectID)}`);
    ok("GET /api/permission/saved?projectID=... → 200", listedByProject.status === 200, `${listedByProject.status} ${listedByProject.body.slice(0, 200)}`);
    const listedByProjectBody = jsonOf(listedByProject);
    for (const item of listedByProjectBody.data as unknown[]) {
      expectSchema("PermissionSaved.Info", listedByProject, item);
    }
    ok("explicit projectID returns the same project entry", (listedByProjectBody.data as any[]).some((p) => p.id === seeded.id), JSON.stringify(listedByProjectBody.data));

    const patched = await request(server, `/api/permission/saved/${seeded.id}`, {
      method: "PATCH",
      body: JSON.stringify({ action: "read", resource: "/home/u/proj/README.md" }),
    });
    ok("PATCH saved existing → 200", patched.status === 200, `${patched.status} ${patched.body.slice(0, 200)}`);
    const patchedBody = jsonOf(patched);
    expectSchema("PermissionSaved.Info", patched, patchedBody.data);
    ok("PATCH updated action/resource", patchedBody.data?.action === "read" && patchedBody.data?.resource === "/home/u/proj/README.md", JSON.stringify(patchedBody.data));
    ok("PATCH preserved id", patchedBody.data?.id === seeded.id, JSON.stringify(patchedBody.data?.id));

    const patchMissing = await request(server, "/api/permission/saved/psv_missing", {
      method: "PATCH",
      body: JSON.stringify({ action: "bash" }),
    });
    ok("PATCH missing saved → 404", patchMissing.status === 404, `${patchMissing.status} ${patchMissing.body.slice(0, 200)}`);
    expectSchema("PermissionSavedNotFoundErrorEncoded", patchMissing);

    const patchBadJson = await request(server, `/api/permission/saved/${seeded.id}`, {
      method: "PATCH",
      body: "{",
      headers: { "content-type": "application/json" },
    });
    ok("PATCH invalid JSON → 400", patchBadJson.status === 400, `${patchBadJson.status} ${patchBadJson.body.slice(0, 200)}`);
    expectSchema("InvalidRequestErrorEncoded", patchBadJson);

    const patchBadType = await request(server, `/api/permission/saved/${seeded.id}`, {
      method: "PATCH",
      body: JSON.stringify({ action: 123 }),
    });
    ok("PATCH invalid field type → 400", patchBadType.status === 400, `${patchBadType.status} ${patchBadType.body.slice(0, 200)}`);
    expectSchema("InvalidRequestErrorEncoded", patchBadType);

    const patchUnknownField = await request(server, `/api/permission/saved/${seeded.id}`, {
      method: "PATCH",
      body: JSON.stringify({ action: "bash", extra: "nope" }),
    });
    ok("PATCH unknown field → 400", patchUnknownField.status === 400, `${patchUnknownField.status} ${patchUnknownField.body.slice(0, 200)}`);
    expectSchema("InvalidRequestErrorEncoded", patchUnknownField);

    const deleted = await request(server, `/api/permission/saved/${seeded.id}`, { method: "DELETE" });
    ok("DELETE saved → 204", deleted.status === 204, `${deleted.status} ${deleted.body.slice(0, 200)}`);

    const afterDelete = jsonOf(await request(server, "/api/permission/saved"));
    ok("deleted entry no longer listed", !(afterDelete.data as any[]).some((p) => p.id === seeded.id), JSON.stringify(afterDelete.data));

    const deleteMissing = await request(server, `/api/permission/saved/${seeded.id}`, { method: "DELETE" });
    ok("DELETE missing saved still 204 (compat)", deleteMissing.status === 204, `${deleteMissing.status}`);
  } finally {
    if (server !== undefined) await stop(server);
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(blobRoot, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------

async function main(): Promise<void> {
  console.log("Track C tests (Permission / Form / Blob / attachments)");
  const root = mkdtempSync(join(tmpdir(), "ocdroid-track-c-blobs-"));
  let server: Server | undefined;
  try {
    const blobs = new BlobStore({ root });
    const ctx = buildContext(blobs);
    ok("ctx.forms is the real FormBridge", ctx.forms instanceof FormBridge);
    server = await serve(ctx);

    resetMocks();
    state.permissions.set(DROID_PERMISSION.id, DROID_PERMISSION);
    state.permissions.set(ALWAYS_PERMISSION.id, ALWAYS_PERMISSION);
    await testPermissions(server);

    resetMocks();
    await testForms(server, ctx);

    await testSavedPermissionsWithStore();

    await testBlobs(server, root);
    await testResolveAttachments();
  } catch (err) {
    failures++;
    console.error("❌ track C test crashed:", err);
    process.exitCode = 1;
  } finally {
    if (server !== undefined) await stop(server);
    rmSync(root, { recursive: true, force: true });
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) {
    console.log(`❌ ${failures} failures`);
    process.exitCode = 1;
  } else {
    console.log("✅ all Track C checks passed");
  }
}

void main();
