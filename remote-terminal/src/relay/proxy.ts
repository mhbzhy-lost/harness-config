/**
 * 中继出站代理支持（HTTP/HTTPS CONNECT 与 SOCKS5）：
 * 优先解析环境变量（HTTPS_PROXY / ALL_PROXY / HTTP_PROXY，遵循 NO_PROXY），
 * macOS 下在直连受阻时可读取系统代理（scutil --proxy）作为 fallback。
 */
import { execFile } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { connect as netConnect, isIP, type Socket } from "node:net";
import tls from "node:tls";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DEFAULT_PROXY_TIMEOUT_MS = 10_000;

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let val = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    val = (val << 8) | n;
  }
  return val >>> 0;
}

function matchCidrV4(ip: string, cidr: string): boolean {
  const slash = cidr.indexOf("/");
  if (slash <= 0) return false;
  const baseIp = cidr.slice(0, slash).trim();
  const prefix = Number(cidr.slice(slash + 1).trim());
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const a = ipv4ToInt(ip);
  const b = ipv4ToInt(baseIp);
  if (a === null || b === null) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (a & mask) === (b & mask);
}

export function matchesBypassRule(host: string, rule: string): boolean {
  const cleanHost = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  let cleanRule = rule.trim().toLowerCase();
  if (!cleanRule || !cleanHost) return false;
  if (cleanRule === "*") return true;
  if (cleanRule === "<local>") return !cleanHost.includes(".");

  if (cleanRule.includes("/")) {
    return matchCidrV4(cleanHost, cleanRule);
  }

  // 去掉可选 :port（非 IPv6 字面量）
  if (!cleanRule.startsWith("[")) {
    const colon = cleanRule.lastIndexOf(":");
    if (colon > 0 && /^\d+$/.test(cleanRule.slice(colon + 1))) {
      cleanRule = cleanRule.slice(0, colon);
    }
  } else {
    cleanRule = cleanRule.replace(/^\[|\]$/g, "");
  }

  if (cleanRule.startsWith("*.")) {
    const suffix = cleanRule.slice(1); // .example.com
    return cleanHost.endsWith(suffix) || cleanHost === cleanRule.slice(2);
  }
  if (cleanRule.startsWith(".")) {
    return cleanHost.endsWith(cleanRule) || cleanHost === cleanRule.slice(1);
  }
  return cleanHost === cleanRule;
}

export function isHostBypassed(host: string, bypassList: string[]): boolean {
  return bypassList.some((rule) => matchesBypassRule(host, rule));
}

export function normalizeProxyUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (!["http:", "https:", "socks:", "socks5:", "socks5h:"].includes(parsed.protocol)) {
    return null;
  }
  if (!parsed.hostname) return null;
  return parsed.toString();
}

export function resolveEnvProxy(targetUrl: string, env: NodeJS.ProcessEnv = process.env): string | null {
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return null;
  }
  const noProxyRaw = env.NO_PROXY ?? env.no_proxy ?? "";
  if (noProxyRaw.trim()) {
    const rules = noProxyRaw.split(",").map((s) => s.trim()).filter(Boolean);
    if (isHostBypassed(target.hostname, rules)) return null;
  }
  const raw =
    env.HARNESS_REMOTE_PROXY ||
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.ALL_PROXY ||
    env.all_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    "";
  return normalizeProxyUrl(raw);
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export function parseScutilProxy(output: string, targetHost: string): string | null {
  const props = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;

  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^ExceptionsList\s*:\s*<array>\s*\{/.test(trimmed)) {
      inExceptions = true;
      continue;
    }
    if (inExceptions) {
      if (trimmed === "}") {
        inExceptions = false;
        continue;
      }
      const itemMatch = /^\d+\s*:\s*(.+)$/.exec(trimmed);
      if (itemMatch?.[1]) exceptions.push(itemMatch[1].trim());
      continue;
    }
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(trimmed);
    if (kv?.[1] && kv[2]) props.set(kv[1], kv[2].trim());
  }

  if (isHostBypassed(targetHost, exceptions)) return null;

  if (props.get("HTTPSEnable") === "1" && props.get("HTTPSProxy") && props.get("HTTPSPort")) {
    return normalizeProxyUrl(`http://${formatHostForUrl(props.get("HTTPSProxy")!)}:${props.get("HTTPSPort")}`);
  }
  if (props.get("HTTPEnable") === "1" && props.get("HTTPProxy") && props.get("HTTPPort")) {
    return normalizeProxyUrl(`http://${formatHostForUrl(props.get("HTTPProxy")!)}:${props.get("HTTPPort")}`);
  }
  if (props.get("SOCKSEnable") === "1" && props.get("SOCKSProxy") && props.get("SOCKSPort")) {
    return normalizeProxyUrl(`socks5h://${formatHostForUrl(props.get("SOCKSProxy")!)}:${props.get("SOCKSPort")}`);
  }
  return null;
}

export async function resolveSystemProxy(targetUrl: string): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return null;
  }
  try {
    const { stdout } = await execFileAsync("scutil", ["--proxy"], { encoding: "utf8", timeout: 2_000 });
    return parseScutilProxy(stdout, target.hostname);
  } catch {
    return null;
  }
}

function connectHttpTunnel(proxy: URL, targetHost: string, targetPort: number, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const isHttpsProxy = proxy.protocol === "https:";
    const proxyPort = Number(proxy.port) || (isHttpsProxy ? 443 : 80);
    const headers: Record<string, string> = {
      Host: `${formatHostForUrl(targetHost)}:${targetPort}`,
    };
    if (proxy.username || proxy.password) {
      const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(creds, "utf8").toString("base64")}`;
    }

    const reqFn = isHttpsProxy ? https.request : http.request;
    let settled = false;
    const done = (err: Error | null, socket?: Socket): void => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(socket!);
    };

    const req = reqFn({
      host: proxy.hostname.replace(/^\[|\]$/g, ""),
      port: proxyPort,
      method: "CONNECT",
      path: `${formatHostForUrl(targetHost)}:${targetPort}`,
      headers,
      timeout: timeoutMs,
    });

    req.on("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        done(new Error(`HTTP 代理 CONNECT 失败：HTTP ${res.statusCode ?? "unknown"}`));
        return;
      }
      if (head && head.length > 0) socket.unshift(head);
      done(null, socket);
    });
    req.on("timeout", () => {
      req.destroy(new Error("HTTP 代理连接超时"));
    });
    req.on("error", (err) => {
      done(err instanceof Error ? err : new Error(String(err)));
    });
    req.end();
  });
}

function encodeSocksAddress(host: string): Buffer {
  const clean = host.replace(/^\[|\]$/g, "");
  const ipVer = isIP(clean);
  if (ipVer === 4) {
    const octets = clean.split(".").map((n) => Number(n));
    return Buffer.from([0x01, ...octets]);
  }
  const domain = Buffer.from(clean, "utf8");
  if (domain.length > 255) throw new Error("SOCKS5 目标主机名过长");
  return Buffer.concat([Buffer.from([0x03, domain.length]), domain]);
}

function connectSocks5Tunnel(proxy: URL, targetHost: string, targetPort: number, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const proxyPort = Number(proxy.port) || 1080;
    const sock = netConnect({ host: proxy.hostname.replace(/^\[|\]$/g, ""), port: proxyPort });
    let settled = false;
    let buf = Buffer.alloc(0);
    let stage: "greeting" | "auth" | "connect" = "greeting";

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(err);
    };

    sock.setTimeout(timeoutMs, () => fail(new Error("SOCKS5 代理连接超时")));
    sock.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
    sock.on("close", () => {
      if (!settled) fail(new Error("SOCKS5 代理握手期间连接关闭"));
    });

    const sendConnect = (): void => {
      stage = "connect";
      const addr = encodeSocksAddress(targetHost);
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(targetPort, 0);
      sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addr, portBuf]));
    };

    sock.on("connect", () => {
      const hasAuth = Boolean(proxy.username || proxy.password);
      sock.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    });

    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        const ver = buf[0];
        const method = buf[1];
        buf = buf.subarray(2);
        if (ver !== 0x05 || method === 0xff) {
          fail(new Error("SOCKS5 代理不支持所需认证方式"));
          return;
        }
        if (method === 0x02) {
          stage = "auth";
          const user = Buffer.from(decodeURIComponent(proxy.username), "utf8");
          const pass = Buffer.from(decodeURIComponent(proxy.password), "utf8");
          if (user.length > 255 || pass.length > 255) {
            fail(new Error("SOCKS5 用户名或密码过长"));
            return;
          }
          sock.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
          return;
        }
        if (method !== 0x00) {
          fail(new Error(`SOCKS5 代理返回未知认证方式：${method}`));
          return;
        }
        sendConnect();
      }

      if (stage === "auth") {
        if (buf.length < 2) return;
        const status = buf[1];
        buf = buf.subarray(2);
        if (status !== 0x00) {
          fail(new Error("SOCKS5 代理认证失败"));
          return;
        }
        sendConnect();
      }

      if (stage === "connect") {
        if (buf.length < 4) return;
        const ver = buf[0];
        const rep = buf[1];
        const atyp = buf[3];
        let needed = 4;
        if (atyp === 0x01) needed += 4 + 2;
        else if (atyp === 0x04) needed += 16 + 2;
        else if (atyp === 0x03) {
          if (buf.length < 5) return;
          needed += 1 + buf[4]! + 2;
        } else {
          fail(new Error(`SOCKS5 代理返回未知地址类型：${atyp}`));
          return;
        }
        if (buf.length < needed) return;
        if (ver !== 0x05 || rep !== 0x00) {
          fail(new Error(`SOCKS5 代理连接失败：code=${rep}`));
          return;
        }
        const remaining = buf.subarray(needed);
        settled = true;
        sock.setTimeout(0);
        sock.removeAllListeners("data");
        sock.removeAllListeners("error");
        sock.removeAllListeners("close");
        sock.removeAllListeners("timeout");
        if (remaining.length > 0) sock.unshift(remaining);
        resolve(sock);
      }
    });
  });
}

async function openProxyTunnel(proxyUrl: string, targetHost: string, targetPort: number, timeoutMs: number): Promise<Socket> {
  const proxy = new URL(proxyUrl);
  if (proxy.protocol === "http:" || proxy.protocol === "https:") {
    return connectHttpTunnel(proxy, targetHost, targetPort, timeoutMs);
  }
  return connectSocks5Tunnel(proxy, targetHost, targetPort, timeoutMs);
}

export class ProxyHttpsAgent extends https.Agent {
  private readonly proxyUrl: string;
  private readonly tlsDefaults: tls.ConnectionOptions;
  private readonly connectTimeoutMs: number;

  constructor(proxyUrl: string, tlsDefaults: tls.ConnectionOptions & { connectTimeoutMs?: number } = {}) {
    super({ keepAlive: false });
    const { connectTimeoutMs, ...rest } = tlsDefaults;
    this.proxyUrl = proxyUrl;
    this.tlsDefaults = rest;
    this.connectTimeoutMs = connectTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  }

  override createConnection(options: https.RequestOptions, cb?: (err: Error | null, socket?: tls.TLSSocket) => void): tls.TLSSocket | undefined {
    const callback = cb ?? (() => {});
    const targetHost = String(options.host ?? options.hostname ?? "").replace(/^\[|\]$/g, "");
    const targetPort = Number(options.port) || 443;

    void openProxyTunnel(this.proxyUrl, targetHost, targetPort, this.connectTimeoutMs)
      .then((tunnelSocket) => {
        const isIp = isIP(targetHost) !== 0;
        const tlsOpts: tls.ConnectionOptions = {
          ...this.tlsDefaults,
          ...(options as tls.ConnectionOptions),
          socket: tunnelSocket,
          host: targetHost,
          port: targetPort,
          ...(isIp ? { servername: undefined } : { servername: (options as tls.ConnectionOptions).servername || targetHost }),
        };
        const tlsSocket = tls.connect(tlsOpts);
        callback(null, tlsSocket);
      })
      .catch((err) => {
        callback(err instanceof Error ? err : new Error(String(err)));
      });
    return undefined;
  }
}

export function createProxyAgent(proxyUrl: string, tlsDefaults: tls.ConnectionOptions & { connectTimeoutMs?: number } = {}): https.Agent {
  return new ProxyHttpsAgent(proxyUrl, tlsDefaults);
}
