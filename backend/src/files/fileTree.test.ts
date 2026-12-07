import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildWorkspaceFileTree, type WorkspaceFileNode } from "./fileTree.js";

function countNodes(nodes: WorkspaceFileNode[]): number {
  return nodes.reduce((total, node) => total + 1 + (node.children ? countNodes(node.children) : 0), 0);
}

test("buildWorkspaceFileTree keeps node_modules shallow and skips dotfiles and system dirs", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cf-tree-shallow-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "index.ts"), "export {};\n");
  fs.mkdirSync(path.join(root, "node_modules", "big-pkg"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules", "big-pkg", "a.js"), "module.exports = 1;\n");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, "$RECYCLE.BIN"), { recursive: true });
  fs.writeFileSync(path.join(root, "README.md"), "# hi\n");

  const tree = buildWorkspaceFileTree(root);
  assert.deepEqual(tree.map((n) => n.name), ["node_modules", "src", "README.md"]);
  assert.deepEqual(tree[0].children, []);
  assert.deepEqual(tree[1].children?.map((n) => n.name), ["index.ts"]);
});

test("buildWorkspaceFileTree ignores symlink cycles without hanging or crashing", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cf-tree-cycle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sub = path.join(root, "sub");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, "file.txt"), "ok\n");
  fs.symlinkSync(root, path.join(sub, "loop-to-root"), "dir");

  const tree = buildWorkspaceFileTree(root);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].name, "sub");
  assert.deepEqual(tree[0].children?.map((n) => n.name), ["file.txt"]);
});

test("buildWorkspaceFileTree enforces maxNodes with BFS so top-level entries remain visible", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cf-tree-bfs-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(path.join(root, "aaa-huge"), { recursive: true });
  for (let i = 0; i < 40; i += 1) {
    fs.writeFileSync(path.join(root, "aaa-huge", `f${i}.txt`), "x");
  }
  fs.mkdirSync(path.join(root, "zzz-src"), { recursive: true });
  fs.writeFileSync(path.join(root, "zzz-src", "app.ts"), "export {};\n");
  fs.writeFileSync(path.join(root, "package.json"), "{}\n");

  const tree = buildWorkspaceFileTree(root, { maxNodes: 10 });
  assert.deepEqual(tree.map((n) => n.name), ["aaa-huge", "zzz-src", "package.json"]);
  assert.ok(countNodes(tree) <= 10);
});
