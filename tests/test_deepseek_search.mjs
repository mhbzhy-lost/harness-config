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
const SERVER_PATH = join(process.cwd(), "plugins/deepseek-search/src/server.ts");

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

test("deepseek-search shape: web_fetch 支持 offset/maxChars 分页续读并给出 _nextOffset", () => {
  // 无转义字符的正文，保证字符数与切片一一对应
  const page = { url: "https://e.com/p", title: "P", content: Array.from({ length: 12_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("") };
  const first = shape.shapeToolPayload("web_fetch", page, {});
  assert.equal(first.content, page.content.slice(0, shape.FETCH_TEXT_BUDGET));
  assert.equal(first._truncated, true);
  assert.equal(first._originalChars, 12_000);
  assert.equal(first._nextOffset, shape.FETCH_TEXT_BUDGET);
  assert.equal("_offset" in first, false);
  const second = shape.shapeToolPayload("web_fetch", page, { offset: first._nextOffset });
  assert.equal(second.content, page.content.slice(shape.FETCH_TEXT_BUDGET));
  assert.equal(second._truncated, false, "续读到末尾不再标记截断");
  assert.equal(second._offset, shape.FETCH_TEXT_BUDGET);
  assert.equal(second._originalChars, 12_000);
  assert.equal("_nextOffset" in second, false, "已到末尾不再给出 _nextOffset");
  assert.equal(first.content + second.content, page.content, "分页拼接必须无损");
  const partial = shape.shapeToolPayload("web_fetch", page, { offset: 2_000, maxChars: 1_000 });
  assert.equal(partial.content, page.content.slice(2_000, 3_000));
  assert.equal(partial._offset, 2_000);
  assert.equal(partial._nextOffset, 3_000);
  assert.equal(partial._truncated, true);
  // maxChars 夹紧到 [500, 8000]，非法 offset 回落 0
  assert.equal(shape.shapeToolPayload("web_fetch", page, { maxChars: 10 }).content.length, shape.FETCH_MIN_CHARS);
  assert.equal(shape.shapeToolPayload("web_fetch", page, { maxChars: 99_999 }).content.length, shape.FETCH_TEXT_BUDGET);
  assert.equal(shape.shapeToolPayload("web_fetch", page, { offset: -5 }).content, first.content);
  // offset 超出末尾：空切片并标记已到末尾
  const beyond = shape.shapeToolPayload("web_fetch", page, { offset: 20_000 });
  assert.equal(beyond.content, "");
  assert.equal(beyond._truncated, false);
  assert.equal(beyond._offset, 20_000);
  assert.equal("_nextOffset" in beyond, false);
  // Exa 形态 results[0] 同样支持续读
  const exa = { results: [{ title: "B", url: "https://e.com/b", text: "t".repeat(8_500) }], statuses: [{ success: true }] };
  const exaNext = shape.shapeToolPayload("web_fetch", exa, { offset: shape.FETCH_TEXT_BUDGET });
  assert.equal(exaNext.results[0].text, "t".repeat(500));
  assert.equal(exaNext.results[0]._truncated, false);
  assert.equal(exaNext.results[0]._offset, shape.FETCH_TEXT_BUDGET);
  assert.deepEqual(exaNext.statuses, [{ success: true }]);
});

test("deepseek-search shape: web_fetch 兼容 data 包装并同时截断 content/markdown 等全部超长正文字段", () => {
  const payload = { data: { url: "https://e.com/c", title: "C", content: "c".repeat(9_000), markdown: "m".repeat(8_500) }, _provider: "deepseek" };
  const snapshot = JSON.stringify(payload);
  const shaped = shape.shapeToolPayload("web_fetch", payload, { maxChars: 3_000 });
  assert.equal(shaped.data.content, "c".repeat(3_000));
  assert.equal(shaped.data.markdown, "m".repeat(3_000), "第二个正文字段不得逃逸");
  assert.equal(shaped.data._truncated, true);
  assert.equal(shaped.data._originalChars, 9_000, "以最长正文为准");
  assert.equal(shaped.data._nextOffset, 3_000);
  assert.equal(shaped.data.title, "C");
  assert.equal(shaped.data.url, "https://e.com/c");
  assert.equal(shaped._provider, "deepseek", "data 之外的顶层字段原样保留");
  assert.equal(JSON.stringify(payload), snapshot, "整形不得修改入参");
  const rest = shape.shapeToolPayload("web_fetch", payload, { offset: 8_999 });
  assert.equal(rest.data.content, "c");
  assert.equal(rest.data._truncated, false);
  assert.equal(rest.data._offset, 8_999);
  // 默认 maxChars 下双字段相加仍超软上限：继续收紧最长正文，整包稳定低于 12,000
  const tight = shape.shapeToolPayload("web_fetch", payload, {});
  assert.ok(tight.data.content.length < shape.FETCH_TEXT_BUDGET, `应继续收紧 content，实际 ${tight.data.content.length}`);
  assert.ok(tight.data.markdown.length <= shape.FETCH_TEXT_BUDGET);
  assert.ok(JSON.stringify(tight).length <= shape.FETCH_SERIALIZE_SOFT_CAP, `实际 ${JSON.stringify(tight).length}`);
  assert.equal(tight.data._nextOffset, tight.data.content.length, "_nextOffset 必须指向真实返回的末尾");
  // 顶层同时含 content 与 markdown
  const top = shape.shapeToolPayload("web_fetch", { content: "c".repeat(9_000), markdown: "m".repeat(9_000) }, { maxChars: 1_000 });
  assert.equal(top.content, "c".repeat(1_000));
  assert.equal(top.markdown, "m".repeat(1_000));
  assert.equal(top._originalChars, 9_000);
  assert.equal(top._nextOffset, 1_000);
});

test("deepseek-search shape: web_search 截断 markdown/body/raw_content 并兼容 data.items，额外正文字段不得绕过总预算", () => {
  const single = shape.shapeToolPayload("web_search", { data: { items: [{ title: "T", url: "https://e.com/1", markdown: "m".repeat(1_200), body: "b".repeat(1_200), raw_content: "r".repeat(1_200) }] } }, {});
  const [item] = single.data.items;
  for (const field of ["markdown", "body", "raw_content"]) {
    assert.ok(item[field].length <= 800 && item[field].endsWith("…"), `${field} 应被截断`);
  }
  assert.equal(item._truncated, true);
  assert.equal(single._outputTruncated, true);
  assert.equal(item.title, "T");
  assert.equal(item.url, "https://e.com/1");

  const many = { data: { items: Array.from({ length: 10 }, (_, i) => ({ title: `T${i}`, url: `https://e.com/${i}`, markdown: "m".repeat(4_000), body: "b".repeat(4_000), raw_content: "r".repeat(4_000) })) } };
  assert.ok(JSON.stringify(many).length > 100_000, "构造数据应远超总预算");
  const shaped = shape.shapeToolPayload("web_search", many, {});
  const text = shape.formatToolResult(shaped).content[0].text;
  assert.ok(text.length < shape.SEARCH_TOTAL_BUDGET, `整形后 ${text.length} 字符应低于总预算 ${shape.SEARCH_TOTAL_BUDGET}`);
  assert.equal(shaped.data.items.length, 10, "不得丢条目");
  assert.equal(shaped._outputTruncated, true);
  shaped.data.items.forEach((entry, i) => {
    assert.equal(entry.title, `T${i}`);
    assert.equal(entry.url, `https://e.com/${i}`);
  });
});

test("deepseek-search shape: web_fetch 正文含大量换行转义时继续收紧，最终序列化 < 12,000 字符且分页无损", () => {
  const content = "x\n".repeat(6_000); // 12,000 字符，其中 6,000 个换行转义后翻倍
  const page = { url: "https://e.com/n", title: "N", content };
  const first = shape.shapeToolPayload("web_fetch", page, {});
  assert.equal(first._truncated, true);
  assert.equal(first._originalChars, 12_000);
  assert.ok(first.content.length < shape.FETCH_TEXT_BUDGET, `转义膨胀时应进一步收紧正文，实际 ${first.content.length}`);
  assert.equal(first.content, content.slice(0, first.content.length), "收紧只能从尾部切除");
  const serialized = shape.formatToolResult(first).content[0].text;
  assert.ok(serialized.length <= shape.FETCH_SERIALIZE_SOFT_CAP, `应落在软上限内，实际 ${serialized.length}`);
  assert.ok(serialized.length < 12_000, `实际 ${serialized.length}`);
  assert.equal(first._nextOffset, first.content.length, "_nextOffset 必须指向真实返回的末尾");
  // 按 _nextOffset 续读直至末尾，拼接后与原文一致
  let offset = 0;
  let joined = "";
  for (let guard = 0; guard < 20; guard++) {
    const part = shape.shapeToolPayload("web_fetch", page, { offset });
    joined += part.content;
    if (!("_nextOffset" in part)) break;
    assert.ok(part._nextOffset > offset, "_nextOffset 必须前进");
    assert.ok(shape.formatToolResult(part).content[0].text.length < 12_000, "续读分页同样低于 12,000");
    offset = part._nextOffset;
  }
  assert.equal(joined, content);
});

test("deepseek-search server: web_fetch 暴露 offset/maxChars 并严格校验，web_search 默认 8 条", async () => {
  const messages = [
    { id: 1, method: "tools/list" },
    { id: 2, method: "tools/call", params: { name: "web_fetch", arguments: { url: "https://e.com/a", offset: -1 } } },
    { id: 3, method: "tools/call", params: { name: "web_fetch", arguments: { url: "https://e.com/a", maxChars: 499 } } },
    { id: 4, method: "tools/call", params: { name: "web_fetch", arguments: { url: "https://e.com/a", maxChars: 8001 } } },
  ];
  const { code, lines } = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH], { stdio: ["pipe", "pipe", "pipe"] });
    const lines = [];
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`server 响应超时, stderr=${stderr}`));
    }, 15_000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
        if (line.trim()) lines.push(JSON.parse(line));
      }
      // 全部响应到齐后再关闭 stdin，避免 server 在回包前因 stdin end 退出
      if (lines.length >= messages.length) child.stdin.end();
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (exitCode) => { clearTimeout(timer); resolve({ code: exitCode, lines, stderr }); });
    for (const message of messages) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  });
  assert.equal(code, 0);
  const byId = Object.fromEntries(lines.map((line) => [line.id, line]));
  const tools = Object.fromEntries(byId[1].result.tools.map((tool) => [tool.name, tool]));
  assert.match(tools.web_search.description, /默认 8 条/);
  assert.equal(tools.web_search.inputSchema.properties.count.description, "结果数量，默认 8");
  const fetchSchema = tools.web_fetch.inputSchema.properties;
  assert.equal(fetchSchema.offset.type, "integer");
  assert.equal(fetchSchema.offset.minimum, 0);
  assert.equal(fetchSchema.maxChars.type, "integer");
  assert.equal(fetchSchema.maxChars.minimum, 500);
  assert.equal(fetchSchema.maxChars.maximum, shape.FETCH_TEXT_BUDGET);
  assert.match(tools.web_fetch.description, /_nextOffset/);
  // 参数校验先于网络请求：非法 offset/maxChars 直接返回 JSON-RPC 错误
  assert.match(byId[2].error.message, /offset/);
  assert.match(byId[3].error.message, /maxChars/);
  assert.match(byId[4].error.message, /maxChars/);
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
