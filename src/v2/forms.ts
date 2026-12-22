/**
 * FormBridge: the 2.6.6 `Form.*` surface over Droid's AskUser / plan-approval
 * questions (API-CONTRACT §3.2).
 *
 * Droid asks questions as v1 `question.asked` events carrying an
 * `OCQuestionRequest` whose id is `que_…`. Rune speaks forms: `Form.Info`
 * objects with `^frm_` ids and typed fields. The bridge owns the stable
 * bidirectional mapping between the two:
 *
 *   - `frm_<same-suffix-as-que>` for adapter-minted request ids, a stable
 *     hash of the request id otherwise, so both directions are total and
 *     deterministic.
 *   - question `i` becomes field `q_<i>`: single-select / free-text questions
 *     map to `Form.StringField`, multi-select ones to `Form.MultiselectField`
 *     (option values are the labels — exactly what `sessions.replyQuestion`
 *     feeds back into Droid).
 *   - a `Form.Answer` (`Record<key, string|string[]|number|boolean>`) is
 *     validated and restored losslessly into `answers: string[][]` for
 *     `sessions.replyQuestion`.
 *
 * Forms live only while their question is pending: replying or cancelling
 * removes the entry, so GET/list stop advertising it and a repeated reply
 * gets a clean 404 instead of silently double-answering Droid.
 */

import { createHash, randomUUID } from "node:crypto";
import type { OCQuestionInfo, OCQuestionRequest } from "../types.js";
import type {
  FormBridgeLike,
  SessionManagerLike,
  V2FormAnswer,
  V2FormField,
  V2FormInfo,
  V2FormOption,
} from "./types.js";

/** Title the plan-approval question carries (see sessions.onPlanApproval). */
export const PLAN_APPROVAL_HEADER = "Plan approval";

const QUESTION_KEY = /^q_(\d+)$/;

export interface FormEntry {
  readonly form: V2FormInfo;
  /** The Droid question behind the form; undefined for client-created forms. */
  readonly request?: OCQuestionRequest;
}

/** Outcome of a validated reply attempt (`applyReply`). */
export type ReplyResult =
  | { status: "ok"; answers: string[][] }
  | { status: "unknown" }
  | { status: "gone" }
  | { status: "invalid"; message: string };

/** `frm_` id for a request id — prefix swap when possible, stable hash otherwise. */
export function formIdForRequestId(requestId: string): string {
  const m = /^que[_-]([0-9A-Za-z]+)$/.exec(requestId);
  if (m !== null) return `frm_${m[1]!}`;
  return `frm_${createHash("sha1").update(requestId).digest("hex")}`;
}

/** A fresh `Form.ID` (`^frm_`). */
export function genFormId(): string {
  return `frm_${randomUUID().replaceAll("-", "")}`;
}

/** Inverse of {@link formIdForRequestId}; undefined for unknown forms. */
export function requestIdForFormId(formId: string): string | undefined {
  const m = /^frm_([0-9A-Za-z]+)$/.exec(formId);
  if (m === null) return undefined;
  return `que_${m[1]!}`;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function fieldTitle(q: OCQuestionInfo): string {
  const header = q.header.trim();
  return header !== "" ? header : truncate(q.question, 80);
}

function formOptions(q: OCQuestionInfo): V2FormOption[] {
  return (q.options ?? []).map((o) => ({
    value: o.label,
    label: o.label,
    ...(o.description !== "" ? { description: o.description } : {}),
  }));
}

/** One OCQuestionInfo → one Form.Field (single-select/string vs multiselect). */
export function questionToField(q: OCQuestionInfo, index: number): V2FormField {
  const key = `q_${index}`;
  const title = fieldTitle(q);
  const description = q.question;
  const custom = q.custom ?? true;
  if (q.multiple === true) {
    return { type: "multiselect", key, title, description, options: formOptions(q), custom };
  }
  const options = formOptions(q);
  return {
    type: "string",
    key,
    title,
    description,
    ...(options.length > 0 ? { options } : {}),
    custom,
  };
}

function formTitle(questions: OCQuestionInfo[]): string {
  const titles = questions.map((q) => fieldTitle(q));
  if (titles.length === 0) return "Droid needs your input";
  return titles.join(" · ");
}

/** OCQuestionRequest → Form.Info (pure; no registry side effects). */
export function buildForm(request: OCQuestionRequest): V2FormInfo {
  const questions = request.questions ?? [];
  const fields: V2FormField[] =
    questions.length > 0
      ? questions.map(questionToField)
      : // A request without questions cannot satisfy Form.Fields (minItems 1);
        // synthesize one free-text field so the shape stays contract-valid.
        [{ type: "string", key: "q_0", custom: true }];
  return {
    id: formIdForRequestId(request.id),
    sessionID: request.sessionID,
    title: formTitle(questions),
    fields,
  };
}

/**
 * Validate a client `Form.Answer` against the originating request's questions
 * and restore `answers: string[][]` in question order. Throws a descriptive
 * error on type mismatches (the route maps that to FormInvalidAnswerError).
 *
 * Question keys not present in the answer mean "not answered" (`[]`); extra
 * keys are schema-legal (`Form.Answer` is an open record) and ignored.
 */
export function answersFromAnswer(request: OCQuestionRequest, answer: V2FormAnswer): string[][] {
  if (answer === null || typeof answer !== "object" || Array.isArray(answer)) {
    throw new Error("answer must be an object keyed by question field (q_0, q_1, …)");
  }
  const questions = request.questions ?? [];
  const answers: string[][] = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const value = (answer as Record<string, unknown>)[`q_${i}`];
    if (value === undefined || value === null) {
      answers.push([]);
      continue;
    }
    if (q.multiple === true) {
      if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
        throw new Error(`answer for q_${i} must be an array of strings (multiselect)`);
      }
      answers.push(value as string[]);
      continue;
    }
    if (typeof value === "string") {
      answers.push([value]);
      continue;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      answers.push([String(value)]);
      continue;
    }
    throw new Error(`answer for q_${i} must be a string (or array of strings when multiselect)`);
  }
  return answers;
}

/**
 * Live registry of pending questions as 2.6.6 forms. Constructed over the
 * SessionManager so replies/cancellations land in Droid through
 * `sessions.replyQuestion` / `sessions.rejectQuestion`.
 */
export class FormBridge implements FormBridgeLike {
  private forms = new Map<string, FormEntry>();
  private byRequest = new Map<string, string>();

  constructor(private readonly sessions: SessionManagerLike) {}

  /** Translate (idempotently) a Droid question request into its `Form.Info`. */
  toForm(request: OCQuestionRequest, _directory: string): V2FormInfo {
    const existing = this.byRequest.get(request.id);
    if (existing !== undefined) {
      const entry = this.forms.get(existing);
      if (entry !== undefined) return entry.form;
    }
    const form = buildForm(request);
    const entry: FormEntry = { form, request };
    this.forms.set(form.id, entry);
    this.byRequest.set(request.id, form.id);
    return form;
  }

  /** Original question request behind a form id. */
  requestOf(formID: string): OCQuestionRequest | undefined {
    return this.forms.get(formID)?.request;
  }

  list(): V2FormInfo[] {
    return [...this.forms.values()].map((e) => e.form);
  }

  forSession(sessionID: string): V2FormInfo[] {
    return this.list().filter((f) => f.sessionID === sessionID);
  }

  get(formID: string): V2FormInfo | undefined {
    return this.forms.get(formID)?.form;
  }

  /** Registry state of a form: pending entry, or why it is gone. */
  statusOf(formID: string): { status: "pending" } | { status: "unknown" } | { status: "settled"; form: V2FormInfo } {
    const entry = this.forms.get(formID);
    if (entry !== undefined) return { status: "pending" };
    // Settled forms keep a tombstone so repeated replies distinguish
    // "was answered/cancelled" (gone) from "never existed" (unknown).
    const settled = this.settled.get(formID);
    if (settled !== undefined) return { status: "settled", form: settled };
    return { status: "unknown" };
  }

  /** True when the form was created through `POST /api/session/:id/form`. */
  isClientCreated(formID: string): boolean {
    return this.forms.get(formID)?.request === undefined && this.forms.has(formID);
  }

  /**
   * `POST /api/session/{id}/form` (`session.form.create`): register a
   * client-created form. A repeated explicit id is a conflict; ids are
   * minted (`^frm_`) when omitted.
   */
  createForm(
    sessionID: string,
    payload: { id?: string | null; title: string; fields: V2FormField[]; metadata?: Record<string, unknown> },
  ): { ok: true; form: V2FormInfo } | { ok: false; reason: "invalid" | "conflict" } {
    const id = typeof payload.id === "string" && payload.id !== "" ? payload.id : genFormId();
    if (!/^frm_/.test(id)) return { ok: false, reason: "invalid" };
    if (typeof payload.title !== "string" || payload.title === "") return { ok: false, reason: "invalid" };
    if (!Array.isArray(payload.fields) || payload.fields.length === 0) return { ok: false, reason: "invalid" };
    for (const field of payload.fields) {
      if (field === null || typeof field !== "object" || Array.isArray(field)) return { ok: false, reason: "invalid" };
      if (typeof (field as { key?: unknown }).key !== "string" || (field as { key?: string }).key === "") {
        return { ok: false, reason: "invalid" };
      }
    }
    if (this.forms.has(id) || this.settled.has(id)) return { ok: false, reason: "conflict" };
    const form: V2FormInfo = {
      id,
      sessionID,
      title: payload.title,
      fields: payload.fields,
      ...(payload.metadata !== undefined && payload.metadata !== null ? { metadata: payload.metadata } : {}),
    };
    this.forms.set(id, { form });
    return { ok: true, form };
  }

  private settled = new Map<string, V2FormInfo>();

  private remove(formID: string): void {
    const entry = this.forms.get(formID);
    if (entry === undefined) return;
    this.forms.delete(formID);
    if (entry.request !== undefined) this.byRequest.delete(entry.request.id);
    this.settled.set(formID, entry.form);
  }

  /**
   * Validate + deliver a Form.Answer into `sessions.replyQuestion`.
   * - `unknown`: no such form id was ever minted.
   * - `gone`: the form existed but was already answered/cancelled/settled.
   * - `ok`: the answer reached the session manager.
   */
  applyReply(formID: string, answer: V2FormAnswer): ReplyResult {
    const entry = this.forms.get(formID);
    if (entry === undefined) {
      return this.settled.has(formID) ? { status: "gone" } : { status: "unknown" };
    }
    const requestID = entry.request?.id;
    if (requestID === undefined) {
      // Client-created form: no Droid question to answer — just settle it.
      this.remove(formID);
      return { status: "ok", answers: [] };
    }
    let answers: string[][];
    try {
      answers = answersFromAnswer(entry.request!, answer);
    } catch (err) {
      return { status: "invalid", message: err instanceof Error ? err.message : String(err) };
    }
    this.remove(formID);
    const delivered = this.sessions.replyQuestion(requestID, answers);
    return delivered ? { status: "ok", answers } : { status: "gone" };
  }

  /** Convenience wrapper matching `FormBridgeLike.reply` (ok ⇔ delivered). */
  reply(formID: string, answer: V2FormAnswer): boolean {
    return this.applyReply(formID, answer).status === "ok";
  }

  /** Cancel a pending form (optionally with the client's "why" message). */
  cancel(formID: string, _message?: string): boolean {
    const entry = this.forms.get(formID);
    if (entry === undefined) return false;
    const requestID = entry.request?.id;
    this.remove(formID);
    if (requestID !== undefined) this.sessions.rejectQuestion(requestID);
    return true;
  }

  /** Test/diagnostics hook: number of pending forms. */
  get size(): number {
    return this.forms.size;
  }
}
