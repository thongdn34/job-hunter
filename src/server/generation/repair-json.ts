import type { LanguageModelMiddleware } from "ai";
import { z } from "zod";

/**
 * Repairs structural slips in a model's JSON, never its content.
 *
 * With Claude's JSON-tool output on large objects we see the content come back complete and correct but
 * packaged slightly wrong:
 *
 *   - a value encoded as a JSON *string*:  {"scenarios": "[{\"id\": …}]"}
 *     (sometimes the whole object nested in its first field: {"a": "{\"a\": […], \"b\": […]}"})
 *   - an array wrapped in a one-key object: {"interviewPriorities": {"items": […]}}
 *   - extra characters after the closing brace
 *
 * Each repair is driven by the schema's own validation errors (so it only touches the paths the schema
 * rejected), and the result is used only when it then passes the schema, so valid output is never altered.
 */

type Json = unknown;

function isPlainObject(value: Json): value is Record<string, Json> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonContainer(value: Json): Json | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return undefined;
  try {
    return JSON.parse(trimmed) as Json;
  } catch {
    return undefined;
  }
}

/** The first complete JSON object/array in `text` (ignores anything after it), or null. */
export function firstJsonValue(text: string): string | null {
  const start = text.search(/[{[]/);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function getAt(root: Json, path: readonly PropertyKey[]): Json {
  let node: Json = root;
  for (const key of path) {
    if (node === null || typeof node !== "object") return undefined;
    node = (node as Record<PropertyKey, Json>)[key];
  }
  return node;
}

function setAt(root: Json, path: readonly PropertyKey[], value: Json): Json {
  if (path.length === 0) return value;
  const parent = getAt(root, path.slice(0, -1));
  if (parent !== null && typeof parent === "object") {
    (parent as Record<PropertyKey, Json>)[path[path.length - 1]] = value;
  }
  return root;
}

/** One repair round: fixes the paths the schema rejected. Returns whether anything changed. */
function repairRound(root: Json, issues: readonly z.core.$ZodIssue[]): { root: Json; changed: boolean } {
  let changed = false;
  let current = root;
  for (const issue of issues) {
    if (issue.code !== "invalid_type" || (issue.expected !== "array" && issue.expected !== "object")) continue;
    const node = getAt(current, issue.path);

    const decoded = parseJsonContainer(node);
    if (decoded !== undefined) {
      const key = issue.path[issue.path.length - 1];
      if (issue.path.length === 1 && isPlainObject(decoded) && typeof key === "string" && key in decoded) {
        // The whole object was nested inside its own first field.
        const rootObject = current as Record<string, Json>;
        const { [key]: _own, ...outer } = rootObject;
        void _own;
        current = { ...outer, ...decoded };
      } else {
        current = setAt(current, issue.path, decoded);
      }
      changed = true;
      continue;
    }

    if (issue.expected === "array" && isPlainObject(node)) {
      const entries = Object.entries(node);
      if (entries.length === 1 && Array.isArray(entries[0][1])) {
        current = setAt(current, issue.path, entries[0][1]);
        changed = true;
      }
    }
  }
  return { root: current, changed };
}

/** Returns `text` unchanged unless it fails the schema and a repaired form passes it. */
export function repairModelJson(text: string, schema: z.ZodType): string {
  let parsed: Json;
  try {
    parsed = JSON.parse(text) as Json;
  } catch {
    const prefix = firstJsonValue(text);
    if (prefix === null) return text;
    try {
      parsed = JSON.parse(prefix) as Json;
    } catch {
      return text;
    }
  }

  // A value that was returned as a JSON string at the top level.
  const whole = parseJsonContainer(parsed);
  if (whole !== undefined) parsed = whole;

  let root = parsed;
  for (let round = 0; round < 6; round += 1) {
    const result = schema.safeParse(root);
    if (result.success) {
      const repaired = JSON.stringify(root);
      return repaired === text ? text : repaired;
    }
    const next = repairRound(root, result.error.issues);
    if (!next.changed) return text;
    root = next.root;
  }
  return text;
}

export function repairModelJsonMiddleware(schema: z.ZodType): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",
    // Streaming: the structured output is only used once complete, so buffer each text block and emit the
    // (possibly repaired) text in one piece when the block ends.
    wrapStream: async ({ doStream }) => {
      const { stream, ...rest } = await doStream();
      const buffers = new Map<string, string>();
      const repaired = stream.pipeThrough(
        new TransformStream({
          transform(part, controller) {
            if (part.type === "text-delta") {
              buffers.set(part.id, (buffers.get(part.id) ?? "") + part.delta);
              return;
            }
            if (part.type === "text-end") {
              const text = repairModelJson(buffers.get(part.id) ?? "", schema);
              buffers.delete(part.id);
              if (text.length > 0) controller.enqueue({ type: "text-delta", id: part.id, delta: text });
            }
            controller.enqueue(part);
          },
        }),
      );
      return { stream: repaired, ...rest };
    },
    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate();
      return {
        ...result,
        content: result.content.map((part) =>
          part.type === "text" ? { ...part, text: repairModelJson(part.text, schema) } : part,
        ),
      };
    },
  };
}
