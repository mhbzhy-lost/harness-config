import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import * as providers from "../plugins/deepseek-search/src/providers.ts";
import * as shape from "../plugins/deepseek-search/src/shape.ts";

const PROVIDERS_URL = pathToFileURL(join(process.cwd(), "plugins/deepseek-search/src/providers.ts")).href;

function generateSelfSignedCert() {
  const dir = mkdtempSync(join(tmpdir(), "ds-search-cert-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath,
    "-out", certPath,
    "-days", "1",
    "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
  ], { stdio: "pipe" });
  return {
    dir,
    keyPath,
    certPath,
    key: readFileSync(keyPath),
    cert: readFileSync(certPath),
  };
}

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

function longSearchResults(count) {
  return {
    results: Array.from({ length: count }, (_, i) => ({
      title: `Result ${i}`,
      url: `https://example.com/page-${i}`,
      snippet: `s${i}`.padEnd(1500, "s"),
      summary: `y${i}`.padEnd(1500, "y"),
      content: `z${i}`.padEnd(4000, "z"),
      publishedDate: "2026-01-01",
      score: 0.9,
    })),
    _provider: "deepseek",
    _fallback: false,
  };
}

test("deepseek-search shape: formatToolResult 使用紧凑 JSON，structuredContent 与文本一致", () => {
  const result = shape.formatToolResult({ a: 1, b: [1, 2], c: { d: "x" } });
  assert.deepEqual(result, { content: [{ type: "text", text: '{"a":1,"b":[1,2],"c":{"d":"x"}}' }], structuredContent: { a: 1, b: [1, 2], c: { d: "x" } } });
  assert.ok(!result.content[0].text.includes("\n"), "不应再使用 2 空格缩进");
  assert.equal("isError" in result, false);
  assert.equal(shape.formatToolResult({ ok: false }, true).isError, true);
});

test("deepseek-search shape: 10 条超长 web_search 整形后 < 10,000 字符且保留全部 title/url", () => {
  const payload = longSearchResults(10);
  const snapshot = JSON.stringify(payload);
  const rawLength = JSON.stringify(payload).length;
  assert.ok(rawLength > 50_000, `构造的原始结果应远超预算，实际 ${rawLength}`);

  const shaped = shape.shapeToolPayload("web_search", payload, { needContent: false });
  const text = shape.formatToolResult(shaped).content[0].text;
  assert.ok(text.length < shape.SEARCH_TOTAL_BUDGET, `整形后 ${text.length} 字符应低于总预算 ${shape.SEARCH_TOTAL_BUDGET}`);
  assert.equal(shaped._outputTruncated, true, "实际截断时应在顶层标记");
  assert.equal(shaped.results.length, 10, "不得丢条目");
  shaped.results.forEach((r, i) => {
    assert.equal(r.title, `Result ${i}`, "不得改写 title");
    assert.equal(r.url, `https://example.com/page-${i}`, "不得改写 url");
    assert.equal(r._truncated, true);
    assert.ok(r.snippet.endsWith("…"), "截断字段应附省略号");
    assert.ok(r.snippet.length <= 800);
  });
  assert.equal(shaped._provider, "deepseek", "顶层元数据原样保留");
  assert.equal(JSON.stringify(payload), snapshot, "整形不得修改入参");
});

test("deepseek-search shape: 单条未超限但整包超预算时按尾端优先收紧，仍保留全部 title/url", () => {
  const payload = { results: Array.from({ length: 50 }, (_, i) => ({ title: `T${i}`, url: `https://example.com/p/${i}`, snippet: "s".repeat(300) })), _provider: "deepseek" };
  assert.ok(JSON.stringify(payload).length > shape.SEARCH_TOTAL_BUDGET, "构造数据应超总预算");
  const shaped = shape.shapeToolPayload("web_search", payload, { needContent: false });
  const text = shape.formatToolResult(shaped).content[0].text;
  assert.ok(text.length < shape.SEARCH_TOTAL_BUDGET, `整形后 ${text.length} 字符应低于总预算`);
  assert.equal(shaped._outputTruncated, true);
  assert.equal(shaped.results.length, 50);
  shaped.results.forEach((item, i) => {
    assert.equal(item.title, `T${i}`);
    assert.equal(item.url, `https://example.com/p/${i}`);
  });
  assert.ok(shaped.results[0].snippet.length > shaped.results.at(-1).snippet.length, "尾端结果应被收紧得更多");
  assert.equal(shaped.results.at(-1)._truncated, true, "被收紧的尾端结果应标记 _truncated");
});

test("deepseek-search shape: needContent 为 true 时放宽单条正文上限", () => {
  const payload = { results: [{ title: "T", url: "https://e.com/1", snippet: "s".repeat(1000), content: "c".repeat(1700) }] };
  const normal = shape.shapeToolPayload("web_search", payload, { needContent: false });
  assert.equal(normal.results[0].snippet.length, 800);
  assert.equal(normal.results[0]._truncated, true);
  const wide = shape.shapeToolPayload("web_search", payload, { needContent: true });
  assert.equal(wide.results[0].snippet, "s".repeat(1000), "宽松档位下 1000 字符摘要应完整保留");
  assert.equal(wide.results[0].content, "c".repeat(1700), "宽松档位下 1700 字符正文应完整保留");
  assert.equal("_truncated" in wide.results[0], false);
  assert.equal("_outputTruncated" in wide, false);
});

test("deepseek-search shape: 兼容 data.results / items 嵌套与 highlights 数组字段", () => {
  const nested = shape.shapeToolPayload("web_search", { data: { results: [{ title: "T", url: "https://e.com/1", highlights: ["h".repeat(1200), "short"] }] } }, {});
  const [hl0, hl1] = nested.data.results[0].highlights;
  assert.ok(hl0.length <= 800 && hl0.endsWith("…"));
  assert.equal(hl1, "short");
  assert.equal(nested._outputTruncated, true);

  const items = shape.shapeToolPayload("web_search", { items: [{ title: "T", url: "https://e.com/1", text: "t".repeat(900) }] }, {});
  assert.ok(items.items[0].text.length <= 800);
  assert.equal(items.items[0].title, "T");
});

test("deepseek-search shape: web_fetch 正文超过 8,000 字符时截断并标记 _truncated/_originalChars", () => {
  for (const field of ["content", "text", "markdown", "body"]) {
    const shaped = shape.shapeToolPayload("web_fetch", { url: "https://e.com/a", title: "A", [field]: "c".repeat(9_000), _provider: "deepseek" }, {});
    assert.equal(shaped[field].length, shape.FETCH_TEXT_BUDGET);
    assert.equal(shaped._truncated, true);
    assert.equal(shaped._originalChars, 9_000);
    assert.equal(shaped.title, "A");
  }
  // Exa 通道形状：正文位于 results[0].text
  const exa = shape.shapeToolPayload("web_fetch", { results: [{ title: "B", url: "https://e.com/b", text: "t".repeat(8_500) }], statuses: [{ success: true }] }, {});
  assert.equal(exa.results[0].text.length, shape.FETCH_TEXT_BUDGET);
  assert.equal(exa.results[0]._truncated, true);
  assert.equal(exa.results[0]._originalChars, 8_500);
  assert.deepEqual(exa.statuses, [{ success: true }]);
});

test("deepseek-search shape: 短结果零修改，整形前后序列化一致且无截断标记", () => {
  const search = { results: [{ title: "T", url: "https://e.com/1", snippet: "short snippet" }], _provider: "exa", _fallback: true };
  const shapedSearch = shape.shapeToolPayload("web_search", search, { needContent: true });
  assert.equal(JSON.stringify(shapedSearch), JSON.stringify(search));
  assert.equal("_outputTruncated" in shapedSearch, false);
  assert.equal("_truncated" in shapedSearch.results[0], false);

  const page = { url: "https://e.com/2", content: "x".repeat(8_000) };
  assert.equal(JSON.stringify(shape.shapeToolPayload("web_fetch", page, {})), JSON.stringify(page));
  assert.equal(JSON.stringify(shape.shapeToolPayload("web_fetch", { results: [{ text: "ok" }] }, {})), JSON.stringify({ results: [{ text: "ok" }] }));
});

test("direct fetch: timeout covers slow response body streaming", async () => {
  assert.equal(typeof providers.postJson, "function", "postJson 必须导出");
  const tls = generateSelfSignedCert();
  const server = createHttpsServer({ key: tls.key, cert: tls.cert }, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"partial":');
    // 故意保持连接不调用 res.end()，模拟慢速/挂起的响应体流
  });

  try {
    const port = await listenServer(server);
    const script = `
      import { postJson, ProviderFailure } from ${JSON.stringify(PROVIDERS_URL)};
      const started = Date.now();
      try {
        await postJson("deepseek", ${JSON.stringify(`https://127.0.0.1:${port}/v1/tools/search`)}, { query: "test" }, { "Content-Type": "application/json" }, { timeoutMs: 150 });
        console.error("UNEXPECTED_SUCCESS");
        process.exit(2);
      } catch (err) {
        const elapsed = Date.now() - started;
        console.log(JSON.stringify({
          isProviderFailure: err instanceof ProviderFailure,
          name: err?.name,
          message: err?.message,
          elapsed,
        }));
      }
    `;
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: { ...process.env, NODE_EXTRA_CA_CERTS: tls.certPath },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => { stdout += c; });
      child.stderr.on("data", (c) => { stderr += c; });
      child.once("error", reject);
      child.once("exit", (code) => resolve({ code, stdout, stderr }));
    });

    assert.equal(result.code, 0, `子进程异常退出 code=${result.code}, stderr=${result.stderr}`);
    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.isProviderFailure, true, `应抛出 ProviderFailure，实际: ${result.stdout}`);
    assert.ok(parsed.elapsed < 600, `慢响应体超时应在 600ms 内触发，实际 ${parsed.elapsed}ms`);
  } finally {
    await closeServer(server);
    rmSync(tls.dir, { recursive: true, force: true });
  }
});

test("proxy tunnel: stalled TLS handshake after CONNECT 200 times out and destroys socket", async () => {
  assert.equal(typeof providers.postJson, "function", "postJson 必须导出");
  const tls = generateSelfSignedCert();
  let proxySocketClosed = false;
  let proxySocketCloseResolve;
  const proxySocketClosedPromise = new Promise((resolve) => {
    proxySocketCloseResolve = resolve;
  });

  const proxy = createHttpServer();
  const proxySockets = new Set();
  proxy.on("connect", (_req, clientSocket) => {
    proxySockets.add(clientSocket);
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    clientSocket.resume();
    clientSocket.once("end", () => clientSocket.destroy());
    clientSocket.once("error", () => clientSocket.destroy());
    clientSocket.once("close", () => {
      proxySockets.delete(clientSocket);
      proxySocketClosed = true;
      proxySocketCloseResolve();
    });
    // CONNECT 200 后故意不返回任何 TLS 握手字节
  });

  try {
    const proxyPort = await listenServer(proxy);
    const started = Date.now();
    await assert.rejects(
      () => providers.postJson(
        "exa",
        "https://127.0.0.1:443/search",
        { query: "test" },
        { "Content-Type": "application/json" },
        { timeoutMs: 150, ca: tls.cert, proxyPort },
      ),
      (err) => err instanceof providers.ProviderFailure,
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 600, `TLS 握手挂死超时应在 600ms 内结束，实际 ${elapsed}ms`);

    await Promise.race([
      proxySocketClosedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("proxy socket 未在超时后关闭")), 500)),
    ]);
    assert.equal(proxySocketClosed, true, "代理侧底层 socket 应收到 close 事件不泄漏");
  } finally {
    for (const s of proxySockets) s.destroy();
    await closeServer(proxy);
    rmSync(tls.dir, { recursive: true, force: true });
  }
});

test("proxy tunnel: premature response close rejects promptly instead of hanging", async () => {
  assert.equal(typeof providers.postJson, "function", "postJson 必须导出");
  const tls = generateSelfSignedCert();
  const targetServer = createHttpsServer({ key: tls.key, cert: tls.cert }, (_req, res) => {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": "1000",
    });
    res.write("hello", () => {
      res.socket?.destroy();
    });
  });

  const proxy = createHttpServer();
  const proxyConns = new Set();
  proxy.on("connect", (req, clientSocket, head) => {
    const [host, portStr] = req.url.split(":");
    const upstream = netConnect(Number(portStr), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    proxyConns.add(clientSocket);
    proxyConns.add(upstream);
    const cleanup = () => {
      proxyConns.delete(clientSocket);
      proxyConns.delete(upstream);
      clientSocket.destroy();
      upstream.destroy();
    };
    upstream.on("error", cleanup);
    clientSocket.on("error", cleanup);
    upstream.on("close", () => clientSocket.destroy());
    clientSocket.on("close", () => upstream.destroy());
  });

  try {
    const targetPort = await listenServer(targetServer);
    const proxyPort = await listenServer(proxy);
    const started = Date.now();
    await assert.rejects(
      () => providers.postJson(
        "exa",
        `https://127.0.0.1:${targetPort}/search`,
        { query: "test" },
        { "Content-Type": "application/json" },
        { timeoutMs: 2000, ca: tls.cert, proxyPort },
      ),
      (err) => err instanceof providers.ProviderFailure,
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 500, `premature close 应在 500ms 内立即 reject，实际 ${elapsed}ms`);
  } finally {
    for (const s of proxyConns) s.destroy();
    await closeServer(proxy);
    await closeServer(targetServer);
    rmSync(tls.dir, { recursive: true, force: true });
  }
});

test("proxy tunnel: getProxyTunnelAgent reuses agent per port with idle timeout", () => {
  assert.equal(typeof providers.getProxyTunnelAgent, "function", "getProxyTunnelAgent 必须导出");
  const agentA1 = providers.getProxyTunnelAgent(18081);
  const agentA2 = providers.getProxyTunnelAgent(18081);
  const agentB = providers.getProxyTunnelAgent(18082);
  const customAgent = providers.getProxyTunnelAgent(18081, { timeoutMs: 123 });

  try {
    assert.equal(agentA1, agentA2, "相同端口两次获取应返回同一 Agent 实例");
    assert.notEqual(agentA1, agentB, "不同端口应返回不同 Agent 实例");
    assert.notEqual(customAgent, agentA1, "传入自定义选项不应复用或污染默认端口缓存池");
    assert.equal(providers.getProxyTunnelAgent(18081), agentA1, "自定义调用后默认池实例保持不变");
    assert.equal(agentA1.keepAlive, true);
    assert.equal(agentA1.maxSockets, 8);
    assert.equal(agentA1.options.timeout, 30_000);
  } finally {
    agentA1.destroy();
    agentB.destroy();
    customAgent.destroy();
  }
});

test("proxy tunnel: postJson reuses pooled ProxyTunnelAgent across consecutive default requests", async () => {
  const tls = generateSelfSignedCert();
  const targetServer = createHttpsServer({ key: tls.key, cert: tls.cert }, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  let connectCount = 0;
  const proxy = createHttpServer();
  const proxyConns = new Set();
  proxy.on("connect", (req, clientSocket, head) => {
    connectCount += 1;
    const [host, portStr] = req.url.split(":");
    const upstream = netConnect(Number(portStr), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    proxyConns.add(clientSocket);
    proxyConns.add(upstream);
    const cleanup = () => {
      proxyConns.delete(clientSocket);
      proxyConns.delete(upstream);
      clientSocket.destroy();
      upstream.destroy();
    };
    upstream.on("error", cleanup);
    clientSocket.on("error", cleanup);
    upstream.on("close", () => clientSocket.destroy());
    clientSocket.on("close", () => upstream.destroy());
  });

  try {
    const targetPort = await listenServer(targetServer);
    const proxyPort = await listenServer(proxy);
    const script = `
      import { postJson, getProxyTunnelAgent } from ${JSON.stringify(PROVIDERS_URL)};
      const url = ${JSON.stringify(`https://127.0.0.1:${targetPort}/search`)};
      const r1 = await postJson("exa", url, { q: 1 }, { "Content-Type": "application/json" }, { proxyPort: ${proxyPort} });
      const r2 = await postJson("exa", url, { q: 2 }, { "Content-Type": "application/json" }, { proxyPort: ${proxyPort} });
      getProxyTunnelAgent(${proxyPort}).destroy();
      console.log(JSON.stringify({ s1: r1.status, s2: r2.status }));
    `;
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: { ...process.env, NODE_EXTRA_CA_CERTS: tls.certPath },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => { stdout += c; });
      child.stderr.on("data", (c) => { stderr += c; });
      child.once("error", reject);
      child.once("exit", (code) => resolve({ code, stdout, stderr }));
    });

    assert.equal(result.code, 0, `子进程异常退出 code=${result.code}, stderr=${result.stderr}`);
    const parsed = JSON.parse(result.stdout.trim());
    assert.deepEqual(parsed, { s1: 200, s2: 200 });
    assert.equal(connectCount, 1, `连续两次默认 postJson 应复用代理池中的同一隧道，实际 CONNECT 次数=${connectCount}`);
  } finally {
    for (const s of proxyConns) s.destroy();
    await closeServer(proxy);
    await closeServer(targetServer);
    rmSync(tls.dir, { recursive: true, force: true });
  }
});
