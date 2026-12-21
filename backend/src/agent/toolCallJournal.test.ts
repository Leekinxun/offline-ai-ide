import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ToolCallJournal, type ToolCallState } from "./toolCallJournal.js";

function workspace(t: test.TestContext): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-tool-journal-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function states(journal: ToolCallJournal, filter: Parameters<ToolCallJournal["list"]>[0] = {}): Record<string, ToolCallState> {
  return Object.fromEntries(journal.list(filter).map((entry) => [entry.toolCallId, entry.state]));
}

test("ToolCallJournal recovers only nonterminal calls in the admitted run and persists the recovery", (t) => {
  const journal = new ToolCallJournal(workspace(t));
  const scope = { runId: "run-a", conversationId: "conversation-a" };
  journal.prepare({ ...scope, requestId: "request-1", toolCallId: "running", name: "bash", input: { command: "pwd" } });
  journal.start({ ...scope, requestId: "request-1", toolCallId: "running" });
  journal.prepare({ ...scope, requestId: "request-2", toolCallId: "prepared", name: "read_file" });
  journal.prepare({ ...scope, requestId: "request-2", toolCallId: "completed", name: "read_file" });
  journal.start({ ...scope, requestId: "request-2", toolCallId: "completed" });
  journal.complete({ ...scope, requestId: "request-2", toolCallId: "completed" }, "done");
  journal.prepare({ ...scope, requestId: "request-2", toolCallId: "failed", name: "bash" });
  journal.fail({ ...scope, requestId: "request-2", toolCallId: "failed" }, "failed before start");
  journal.prepare({ ...scope, requestId: "request-2", toolCallId: "denied", name: "write_file" });
  journal.deny({ ...scope, requestId: "request-2", toolCallId: "denied" }, "user denied");

  const before = fs.readFileSync(journal.filePath, "utf8");
  const recovered = journal.recoverInterrupted(scope);

  assert.deepEqual(recovered.map((entry) => entry.toolCallId), ["running", "prepared"]);
  assert.ok(recovered.every((entry) => entry.state === "interrupted_unknown" && entry.endedAt !== undefined));
  assert.deepEqual(journal.recoverInterrupted(scope), []);
  assert.deepEqual(states(journal, scope), {
    running: "interrupted_unknown",
    prepared: "interrupted_unknown",
    completed: "completed",
    failed: "failed",
    denied: "denied",
  });
  const after = fs.readFileSync(journal.filePath, "utf8");
  assert.equal(after.startsWith(before), true);
  assert.equal(after.trimEnd().split("\n").length, before.trimEnd().split("\n").length + 2);
});

test("ToolCallJournal isolates identical request and tool ids across runs", (t) => {
  const journal = new ToolCallJournal(workspace(t));
  const runA = { runId: "run-a", conversationId: "conversation-a" };
  const runB = { runId: "run-b", conversationId: "conversation-b" };
  for (const scope of [runA, runB]) {
    journal.prepare({ ...scope, requestId: "same-request", toolCallId: "same-call", name: "read_file" });
    journal.start({ ...scope, requestId: "same-request", toolCallId: "same-call" });
  }

  assert.deepEqual(journal.recoverInterrupted(runA).map((entry) => entry.runId), ["run-a"]);
  assert.equal(journal.list(runB)[0]?.state, "running");
  assert.equal(journal.complete({ ...runB, requestId: "same-request", toolCallId: "same-call" }, "ok").state, "completed");
  assert.deepEqual(states(journal), { "same-call": "completed" });
  assert.deepEqual(states(journal, runA), { "same-call": "interrupted_unknown" });
});

test("ToolCallJournal preserves but never recovers unscoped legacy v1 entries", (t) => {
  const root = workspace(t);
  const journal = new ToolCallJournal(root);
  fs.mkdirSync(path.dirname(journal.filePath), { recursive: true });
  fs.writeFileSync(journal.filePath, `${JSON.stringify({
    schemaVersion: 1,
    sequence: 1,
    requestId: "legacy-request",
    toolCallId: "legacy-call",
    name: "bash",
    input: {},
    state: "running",
    createdAt: 1,
    updatedAt: 1,
  })}\n`);
  journal.prepare({ runId: "run-a", conversationId: "conversation-a", requestId: "request-1", toolCallId: "scoped-call", name: "read_file" });

  const recovered = journal.recoverInterrupted({ runId: "run-a", conversationId: "conversation-a" });

  assert.deepEqual(recovered.map((entry) => entry.toolCallId), ["scoped-call"]);
  assert.equal(journal.list({ requestId: "legacy-request" })[0]?.state, "running");
  assert.equal(journal.list({ requestId: "legacy-request" })[0]?.schemaVersion, 1);
});

test("ToolCallJournal requires an explicit or constructor-bound run for recovery", (t) => {
  const root = workspace(t);
  const journal = new ToolCallJournal(root);
  journal.prepare({ runId: "run-a", requestId: "request-1", toolCallId: "call-1", name: "read_file" });
  assert.throws(() => journal.recoverInterrupted(), /runId/);
  assert.equal(new ToolCallJournal(root, { runId: "run-a" }).recoverInterrupted()[0]?.state, "interrupted_unknown");
});

test("ToolCallJournal ignores a truncated trailing line and appends valid records after it", (t) => {
  const journal = new ToolCallJournal(workspace(t));
  const scope = { runId: "run-a", conversationId: "conversation-a" };
  journal.prepare({ ...scope, requestId: "request-2", toolCallId: "call-1", name: "bash" });
  journal.start({ ...scope, requestId: "request-2", toolCallId: "call-1" });
  const validPrefix = fs.readFileSync(journal.filePath, "utf8");
  fs.appendFileSync(journal.filePath, '{"schemaVersion":2,"sequence":999');

  assert.equal(new ToolCallJournal(journal.workspaceDir).list(scope)[0]?.state, "running");
  journal.complete({ ...scope, requestId: "request-2", toolCallId: "call-1" }, "ok");

  const contents = fs.readFileSync(journal.filePath, "utf8");
  assert.equal(contents.startsWith(validPrefix), true);
  assert.equal(contents.includes('{"schemaVersion":2,"sequence":999\n'), true);
  assert.equal(new ToolCallJournal(journal.workspaceDir).list(scope)[0]?.state, "completed");
});

test("ToolCallJournal refuses symlinked journal directories", (t) => {
  const root = workspace(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-tool-journal-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".history"));
  try {
    fs.symlinkSync(outside, path.join(root, ".history", "tool-calls"), "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("symlink creation is not permitted on this host");
      return;
    }
    throw error;
  }
  const journal = new ToolCallJournal(root);

  assert.throws(() => journal.prepare({ requestId: "request-1", toolCallId: "call-1", name: "read_file" }), /symlink|non-directory/i);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("ToolCallJournal refuses a broken symlink at the journal file path", (t) => {
  const root = workspace(t);
  const outside = path.join(root, "outside-journal.jsonl");
  const journal = new ToolCallJournal(root);
  fs.mkdirSync(path.dirname(journal.filePath), { recursive: true });
  try {
    fs.symlinkSync(outside, journal.filePath, "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("symlink creation is not permitted on this host");
      return;
    }
    throw error;
  }

  assert.throws(() => journal.list(), /symlink/i);
  assert.throws(() => journal.prepare({ requestId: "request-1", toolCallId: "call-1", name: "read_file" }), /symlink/i);
  assert.equal(fs.existsSync(outside), false);
});
