import assert from "node:assert/strict";
import test from "node:test";
import { OrderedEventLane } from "./orderedEventLane.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

test("OrderedEventLane serializes operations and preserves enqueue order", async () => {
  const lane = new OrderedEventLane<string>();
  const releaseFirst = deferred<void>();
  const events: string[] = [];
  const first = lane.enqueue(async () => {
    events.push("first:start");
    await releaseFirst.promise;
    events.push("first:end");
    return "first";
  });
  const second = lane.enqueue(() => {
    events.push("second");
    return "second";
  });

  await nextTurn();
  assert.deepEqual(events, ["first:start"]);
  releaseFirst.resolve();
  assert.equal(await first, "first");
  assert.equal(await second, "second");
  await lane.drain();
  assert.deepEqual(events, ["first:start", "first:end", "second"]);
});

test("OrderedEventLane continues after synchronous and asynchronous failures", async () => {
  const lane = new OrderedEventLane<string>();
  const synchronousFailure = lane.enqueue(() => {
    throw new Error("sync failure");
  });
  const asynchronousFailure = lane.enqueue(async () => {
    throw new Error("async failure");
  });
  const success = lane.enqueue(() => "continued");

  await assert.rejects(synchronousFailure, /sync failure/);
  await assert.rejects(asynchronousFailure, /async failure/);
  assert.equal(await success, "continued");
  await lane.drain();
});

test("OrderedEventLane drain waits for work added while draining", async () => {
  const lane = new OrderedEventLane<void>();
  const releaseFirst = deferred<void>();
  let secondRan = false;
  lane.enqueue(() => releaseFirst.promise);
  const draining = lane.drain();
  lane.enqueue(() => {
    secondRan = true;
  });

  await nextTurn();
  assert.equal(secondRan, false);
  releaseFirst.resolve();
  await draining;
  assert.equal(secondRan, true);
  await lane.drain();
});
