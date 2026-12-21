import assert from "node:assert/strict";
import test from "node:test";
import { SteeringQueue } from "./steeringQueue.js";

test("SteeringQueue drains corrections in FIFO order", () => {
  const queue = new SteeringQueue<string>();
  assert.equal(queue.hasPending(), false);
  queue.enqueue("first");
  queue.enqueue("second");
  queue.enqueue("third");
  assert.equal(queue.hasPending(), true);
  assert.deepEqual(queue.drain(), ["first", "second", "third"]);
  assert.equal(queue.hasPending(), false);
  assert.deepEqual(queue.drain(), []);
});

test("SteeringQueue notifies subscribers on queue changes and supports unsubscribe", () => {
  const queue = new SteeringQueue<number>();
  const pendingStates: boolean[] = [];
  const unsubscribe = queue.subscribe(() => { pendingStates.push(queue.hasPending()); });
  queue.enqueue(1);
  queue.drain();
  unsubscribe();
  queue.enqueue(2);
  assert.deepEqual(pendingStates, [true, false]);
});

test("SteeringQueue isolates subscriber failures and retains reentrant enqueues", () => {
  const queue = new SteeringQueue<string>();
  let notifications = 0;
  let queuedDuringDrain = false;
  queue.subscribe(() => { throw new Error("subscriber failed"); });
  queue.subscribe(() => {
    notifications += 1;
    if (!queuedDuringDrain && !queue.hasPending()) {
      queuedDuringDrain = true;
      queue.enqueue("later");
    }
  });
  assert.doesNotThrow(() => { queue.enqueue("first"); });
  assert.deepEqual(queue.drain(), ["first"]);
  assert.equal(queue.hasPending(), true);
  assert.deepEqual(queue.drain(), ["later"]);
  assert.equal(notifications, 4);
});
