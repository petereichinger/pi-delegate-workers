import assert from "node:assert/strict";
import test from "node:test";
import { liveRoute } from "./model.ts";
import { DEFAULT_FEATURES } from "../../extensions/config.ts";
import { createWorkerCoordinator } from "../../extensions/coordinator.ts";
import { scheduleTask } from "../../extensions/index.ts";
import { createRpcUiDialogQueue } from "../../extensions/ui-dialog-queue.ts";

test("real reviewer replicas agree and retain both structured results", { timeout: 210_000 }, async (t) => {
  const route = await liveRoute("replicas");
  t.diagnostic(`Model: ${route.model ?? "Pi default"}; thinking: ${route.thinkingLevel ?? "Pi default"}`);
  const coordinator = await createWorkerCoordinator({ maxActive: 2, maxLive: 4 });
  const ctx = {
    cwd: process.cwd(),
    ui: { theme: { fg: (_color: string, text: string) => text }, setWidget: () => undefined },
  } as unknown as Parameters<typeof scheduleTask>[0];
  const task = {
    ...route,
    role: "reviewer" as const,
    tools: ["read"],
    replicas: true,
    timeoutMs: 180_000,
    task: "Review this arithmetic statement for correctness: 2 + 2 = 4. Approve if it is correct. In the requested data report the sum as the number 4.",
    outputSchema: {
      type: "object", properties: { sum: { type: "integer", const: 4 } },
      required: ["sum"], additionalProperties: false,
    },
  };
  try {
    const result = await scheduleTask(ctx, new Map(), new Map(), coordinator, task, "w1", {
      signal: t.signal,
      features: { ...DEFAULT_FEATURES, replicas: true, advisor: false },
      uiDialogQueue: createRpcUiDialogQueue(),
      reportInputStatus: () => undefined,
    });
    assert.equal(result.ok, true, result.output);
    assert.equal(result.outcome, "agreed", result.output);
    assert.equal(result.verdict, "approve", result.output);
    assert.equal(result.arbitration, undefined);
    assert.ok(result.reviews, result.output);
    assert.deepEqual(result.reviews.map((review) => review.id), ["w1.1", "w1.2"]);
    for (const review of result.reviews) {
      assert.equal(review.ok, true, result.output);
      assert.equal(review.verdict, "approve", result.output);
      assert.ok(Array.isArray(review.findings), result.output);
      assert.equal(review.dataError, undefined, result.output);
      assert.deepEqual(review.data, { sum: 4 });
    }
  } finally {
    await coordinator.close();
  }
});
