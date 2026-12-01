import { describe, expect, it } from "vitest";
import { z } from "zod";
import { firstJsonValue, repairModelJson, repairModelJsonMiddleware } from "./repair-json";

const scenarios = z.object({ scenarios: z.array(z.object({ id: z.string() })).min(1) });
const assessment = z.object({ interviewPriorities: z.array(z.string()), gaps: z.array(z.string()) });
const nested = z.object({ plans: z.array(z.object({ id: z.string(), tasks: z.array(z.string()) })) });

const repaired = (value: unknown, schema: z.ZodType) => JSON.parse(repairModelJson(JSON.stringify(value), schema));

describe("repairModelJson", () => {
  it("leaves output that already matches the schema untouched", () => {
    const text = JSON.stringify({ scenarios: [{ id: "a" }] });
    expect(repairModelJson(text, scenarios)).toBe(text);
  });

  it("decodes an array that was returned as a JSON string", () => {
    expect(repaired({ scenarios: JSON.stringify([{ id: "a" }, { id: "b" }]) }, scenarios)).toEqual({
      scenarios: [{ id: "a" }, { id: "b" }],
    });
  });

  it("unwraps a whole object that was nested as a string inside its first field", () => {
    const inner = { interviewPriorities: ["p1"], gaps: ["g1"] };
    expect(repaired({ interviewPriorities: JSON.stringify(inner) }, assessment)).toEqual(inner);
  });

  it("keeps sibling fields when only one field is encoded", () => {
    expect(repaired({ interviewPriorities: JSON.stringify(["p1"]), gaps: ["g1"] }, assessment)).toEqual({
      interviewPriorities: ["p1"],
      gaps: ["g1"],
    });
  });

  it("decodes output that is itself a JSON string", () => {
    const text = JSON.stringify(JSON.stringify({ scenarios: [{ id: "a" }] }));
    expect(JSON.parse(repairModelJson(text, scenarios))).toEqual({ scenarios: [{ id: "a" }] });
  });

  it("unwraps arrays the model wrapped in a one-key object", () => {
    expect(repaired({ interviewPriorities: { items: ["p1"] }, gaps: { items: ["g1", "g2"] } }, assessment)).toEqual({
      interviewPriorities: ["p1"],
      gaps: ["g1", "g2"],
    });
  });

  it("repairs nested paths, not only top-level fields", () => {
    expect(
      repaired(
        {
          plans: [
            { id: "1d", tasks: { items: ["t1"] } },
            { id: "2d", tasks: JSON.stringify(["t2"]) },
          ],
        },
        nested,
      ),
    ).toEqual({
      plans: [
        { id: "1d", tasks: ["t1"] },
        { id: "2d", tasks: ["t2"] },
      ],
    });
  });

  it("drops characters after the closing brace", () => {
    const valid = JSON.stringify({ scenarios: [{ id: "a" }] });
    expect(JSON.parse(repairModelJson(`${valid}}`, scenarios))).toEqual({ scenarios: [{ id: "a" }] });
    expect(JSON.parse(repairModelJson(`${valid}\n\nDone.`, scenarios))).toEqual({ scenarios: [{ id: "a" }] });
  });

  it("never changes a legitimate string value that looks like JSON", () => {
    const schema = z.object({ snippet: z.string() });
    const text = JSON.stringify({ snippet: "[1, 2, 3]" });
    expect(repairModelJson(text, schema)).toBe(text);
  });

  it("never touches a one-key object that the schema accepts", () => {
    const schema = z.object({ wrapper: z.object({ items: z.array(z.string()) }) });
    const text = JSON.stringify({ wrapper: { items: ["a"] } });
    expect(repairModelJson(text, schema)).toBe(text);
  });

  it("returns the original text when the repaired form still fails the schema", () => {
    const text = JSON.stringify({ scenarios: JSON.stringify([{ nope: 1 }]) });
    expect(repairModelJson(text, scenarios)).toBe(text);
  });

  it("returns truncated output as is", () => {
    const truncated = '{"scenarios": [{"id": "a"}, {"id":';
    expect(repairModelJson(truncated, scenarios)).toBe(truncated);
    expect(firstJsonValue(truncated)).toBeNull();
  });
});

describe("firstJsonValue", () => {
  it("handles braces and escaped quotes inside strings", () => {
    expect(firstJsonValue('{"a": "}{\\"", "b": [1]} trailing')).toBe('{"a": "}{\\"", "b": [1]}');
  });
});

describe("repairModelJsonMiddleware (streaming)", () => {
  async function run(parts: Array<Record<string, unknown>>) {
    const middleware = repairModelJsonMiddleware(scenarios);
    const doStream = async () => ({
      stream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      }),
      request: { body: "kept" },
    });
    // The middleware only uses doStream; the remaining wrapStream arguments are irrelevant here.
    const result = await middleware.wrapStream!({ doStream } as never);
    const out: Array<Record<string, unknown>> = [];
    for await (const part of result.stream as unknown as AsyncIterable<Record<string, unknown>>) out.push(part);
    return { out, result };
  }

  it("buffers a text block and emits the repaired text once, keeping other parts", async () => {
    const encoded = JSON.stringify({ scenarios: JSON.stringify([{ id: "a" }]) });
    const { out, result } = await run([
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "1" },
      { type: "text-delta", id: "1", delta: encoded.slice(0, 20) },
      { type: "text-delta", id: "1", delta: encoded.slice(20) },
      { type: "text-end", id: "1" },
      { type: "finish", finishReason: "stop" },
    ]);
    expect(out.map((p) => p.type)).toEqual(["stream-start", "text-start", "text-delta", "text-end", "finish"]);
    expect(JSON.parse(out.find((p) => p.type === "text-delta")!.delta as string)).toEqual({ scenarios: [{ id: "a" }] });
    expect((result as { request?: unknown }).request).toEqual({ body: "kept" });
  });

  it("passes already-valid output through unchanged", async () => {
    const valid = JSON.stringify({ scenarios: [{ id: "a" }] });
    const { out } = await run([
      { type: "text-start", id: "1" },
      { type: "text-delta", id: "1", delta: valid },
      { type: "text-end", id: "1" },
    ]);
    expect(out.find((p) => p.type === "text-delta")!.delta).toBe(valid);
  });
});
