const assert = require("node:assert/strict");
const http = require("node:http");
const { test } = require("node:test");
const { checkHealth, tokenHeader } = require("./backend.cjs");

test("tokenHeader matches CrownForge bootstrap header contract", () => {
  assert.equal(tokenHeader, "X-CrownForge-Desktop-Bootstrap");
});

test("checkHealth verifies 200 OK from health endpoint", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const origin = `http://127.0.0.1:${server.address().port}`;
  await assert.doesNotReject(() => checkHealth(origin));
});

test("checkHealth rejects non-200 responses", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(503);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const origin = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(() => checkHealth(origin), /健康检查失败/);
});
