/**
 * OpenAPI 2.6.6 contract-validation harness, shared by every Phase 1 track
 * test (`contrib/v26-track-*.test.ts`) and the Phase 0 self-check
 * (`contrib/v26-contract.ts`).
 *
 * Loads `docs/v2.6/opencode-2.6.6-openapi.json` and compiles its component
 * schemas with Ajv (draft 2020-12, the dialect the 3.1.0 document uses, with
 * ajv-formats for the `format` keywords). Track tests then assert every HTTP
 * response body and SSE frame they produce with:
 *
 *   assertMatchesSchema("Provider.Info", body.data)   // exact component schema
 *   assertMatchesV2Event(frame)                      // V2Event anyOf + type shortcut
 *
 * Deliberately NOT loosened: `additionalProperties: false` and the strict
 * `required` lists stay in force — that strictness is what keeps Rune's Rust
 * deserializer from rejecting our responses.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
// ajv-formats ships CJS; under NodeNext its `export default` interops to the
// module namespace for tsc, so extract the plugin through an explicit shape.
import * as addFormatsModule from "ajv-formats";

type AddFormatsPlugin = (ajv: Ajv2020, options?: { formats?: string[]; mode?: "fast" | "full" }) => void;
const addFormats = (addFormatsModule as unknown as { default: AddFormatsPlugin }).default;

/** URI base the whole spec document is registered under. */
const ROOT_ID = "https://opencode.local/2.6.6";

const OPENAPI_URL = new URL(
  process.env.OCDROID_OPENAPI_PATH ?? "../docs/v2.6/opencode-2.6.6-openapi.json",
  import.meta.url,
);

interface OpenApiSpec {
  openapi: string;
  info: { title: string; version: string };
  components: { schemas: Record<string, unknown> };
}

const spec = JSON.parse(readFileSync(fileURLToPath(OPENAPI_URL), "utf8")) as OpenApiSpec;

if (spec.openapi !== "3.1.0") {
  throw new Error(`unexpected OpenAPI dialect ${spec.openapi} in ${OPENAPI_URL.href} — expected 3.1.0`);
}

// strict: false only turns off Ajv's *meta-schema* linting (the document uses
// OpenAPI-isms like description-only allOf members); every validation rule of
// the schemas themselves still applies.
const ajv = new Ajv2020({ allErrors: true, strict: false, unicodeRegExp: false });
addFormats(ajv);

// Register the full document so fragment refs (`#/components/schemas/X`)
// resolve between sibling schemas exactly as they do inside the spec.
const doc = structuredClone(spec) as OpenApiSpec & { $id: string };
doc.$id = ROOT_ID;
ajv.addSchema(doc as object);

const compiled = new Map<string, ValidateFunction>();

function lookupSchemaName(name: string): string {
  if (name in spec.components.schemas) return name;
  // Allow dotted lookups to be written with spaces for readability ("Provider Info").
  const dotted = name.replaceAll(" ", ".");
  if (dotted in spec.components.schemas) return dotted;
  throw new Error(
    `unknown OpenAPI schema "${name}". Available: ${Object.keys(spec.components.schemas).length} schemas — closest: ${closestNames(name, 5).join(", ")}`,
  );
}

function closestNames(name: string, count: number): string[] {
  const keys = Object.keys(spec.components.schemas);
  const lower = name.toLowerCase();
  return keys
    .map((k) => ({ k, score: k.toLowerCase().includes(lower) ? 0 : levenshtein(k.toLowerCase(), lower) }))
    .sort((a, b) => a.score - b.score)
    .slice(0, count)
    .map((x) => x.k);
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length]![b.length]!;
}

/** Compile (and cache) one component schema by name. */
export function getSchemaValidator(schemaName: string): ValidateFunction {
  const name = lookupSchemaName(schemaName);
  let v = compiled.get(name);
  if (v === undefined) {
    v = ajv.compile({ $ref: `${ROOT_ID}#/components/schemas/${name}` });
    compiled.set(name, v);
  }
  return v;
}

export class ContractViolationError extends Error {
  constructor(
    public readonly schemaName: string,
    public readonly errors: ErrorObject[],
    public readonly data: unknown,
  ) {
    super(formatAssertion(schemaName, errors, data));
    this.name = "ContractViolationError";
  }
}

function formatAssertion(schemaName: string, errors: ErrorObject[], data: unknown): string {
  const lines = errors
    .filter((e) => e.keyword !== "anyOf" || !errors.some((o) => o.keyword !== "anyOf" && o.instancePath === e.instancePath))
    .map((e) => `    at ${e.instancePath || "<root>"}: ${e.message}${detailOf(e)}`);
  const sample = JSON.stringify(data);
  const shown = sample !== undefined && sample.length > 300 ? `${sample.slice(0, 300)}…` : sample;
  return `object does not match OpenAPI 2.6.6 schema "${schemaName}":\n${lines.join("\n")}\n  data: ${shown}`;
}

function detailOf(e: ErrorObject): string {
  const p = e.params as Record<string, unknown>;
  switch (e.keyword) {
    case "additionalProperties":
      return ` (unexpected property "${String(p["additionalProperty"])}")`;
    case "required":
      return ` (missing property "${String(p["missingProperty"])}")`;
    case "pattern":
      return ` (must match ${String(p["pattern"])})`;
    case "enum":
      return ` (allowed: ${JSON.stringify(p["allowedValues"])})`;
    default:
      return "";
  }
}

/**
 * Assert `data` validates against the named OpenAPI 2.6.6 component schema.
 * Throws `ContractViolationError` with the Ajv error paths on failure.
 */
export function assertMatchesSchema(schemaName: string, data: unknown): void {
  const validate = getSchemaValidator(schemaName);
  if (validate(data)) return;
  throw new ContractViolationError(schemaName, validate.errors ?? [], data);
}

/**
 * Negative-test assertion: expect `data` to be REJECTED by the schema. Returns
 * silently when Ajv rejects it; throws (test failure) when it unexpectedly
 * validates — keeps "expected rejection" tests honest instead of inverted.
 */
export function assertDoesNotMatchSchema(schemaName: string, data: unknown, why = ""): void {
  const validate = getSchemaValidator(schemaName);
  if (!validate(data)) return;
  throw new Error(
    `expected object to be REJECTED by "${schemaName}"${why ? ` (${why})` : ""} but it validated: ${JSON.stringify(data).slice(0, 200)}`,
  );
}

/**
 * Assert an SSE frame against the `V2Event` anyOf. When the frame carries a
 * known event `type`, that exact event schema is validated first and its
 * errors reported directly — far more actionable than a 90-way anyOf dump.
 */
export function assertMatchesV2Event(frame: unknown): void {
  const type = (frame as { type?: unknown } | null)?.type;
  const eventTypeSchemas = typeof type === "string" ? eventSchemasFor(type) : [];
  if (eventTypeSchemas.length > 0) {
    const validate = getSchemaValidator(eventTypeSchemas[0]!);
    if (validate(frame)) return;
    throw new ContractViolationError(eventTypeSchemas[0]!, validate.errors ?? [], frame);
  }
  const validate = getSchemaValidator("V2Event");
  if (validate(frame)) return;
  throw new ContractViolationError("V2Event", validate.errors ?? [], frame);
}

/** Which component schema(s) encode the event with the given `type`. */
function eventSchemasFor(type: string): string[] {
  const v2Event = spec.components.schemas["V2Event"] as { anyOf?: Array<{ $ref?: string }> } | undefined;
  const refs = (v2Event?.anyOf ?? [])
    .map((branch) => branch.$ref)
    .filter((r): r is string => typeof r === "string")
    .map((r) => r.replace("#/components/schemas/", ""));
  return refs.filter((name) => (spec.components.schemas[name] as { properties?: { type?: { enum?: string[] } } })?.properties?.type?.enum?.[0] === type);
}

/** Number of distinct schemas available in the compiled document. */
export function schemaCount(): number {
  return Object.keys(spec.components.schemas).length;
}

/** Number of schemas compiled so far (smoke signal that compilation works). */
export function compiledCount(): number {
  return compiled.size;
}
