import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LAN_SCRIPT = join(ROOT, "plugins", "home-connect", "scripts", "lan.sh");
const MAC_SCRIPT = join(ROOT, "plugins", "home-connect", "scripts", "mac.sh");

function listenEphemeral() {
  return new Promise((resolveDone, reject) => {
    const server = createServer((socket) => socket.end());
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolveDone({ server, port: addr.port });
    });
  });
}

function makeTempFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "home-connect-lan-mac-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "config"), { recursive: true });
  mkdirSync(join(dir, ".ssh"), { recursive: true });
  mkdirSync(join(dir, "bin"), { recursive: true });
  return dir;
}

function writeExecutable(path, content) {
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
}

test("lan.sh Linux branch succeeds via ip route get and python3 TCP fallback without nc", async (t) => {
  const { server, port } = await listenEphemeral();
  t.after(() => server.close());

  const dir = makeTempFixture(t);
  writeFileSync(
    join(dir, "config", "lan.env"),
    `LAN_HOST=127.0.0.1\nLAN_CIDR=127.0.0.0/8\nLAN_WINDOWS_SSH_PORT=${port}\n`,
  );
  const fakeIp = join(dir, "bin", "ip");
  writeExecutable(
    fakeIp,
    "#!/usr/bin/env bash\necho '127.0.0.1 dev eno1 src 127.0.0.2 uid 1000'\n",
  );

  const res = spawnSync("/bin/bash", [LAN_SCRIPT, "status"], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME_CONNECT_ROOT: dir,
      LAN_UNAME_S: "Linux",
      IP_BIN: fakeIp,
      NC_BIN: "/nonexistent/nc",
    },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), "lan=available");
});

test("lan.sh Linux branch rejects gateway (via) and tunnel interfaces", async (t) => {
  const { server, port } = await listenEphemeral();
  t.after(() => server.close());

  const dir = makeTempFixture(t);
  writeFileSync(
    join(dir, "config", "lan.env"),
    `LAN_HOST=127.0.0.1\nLAN_CIDR=127.0.0.0/8\nLAN_WINDOWS_SSH_PORT=${port}\n`,
  );

  for (const routeLine of [
    "127.0.0.1 via 127.0.0.254 dev eno1 src 127.0.0.2 uid 1000",
    "127.0.0.1 dev tailscale0 src 127.0.0.2 uid 1000",
    "127.0.0.1 dev lo src 127.0.0.2 uid 1000",
  ]) {
    const fakeIp = join(dir, "bin", "ip");
    writeExecutable(fakeIp, `#!/usr/bin/env bash\necho '${routeLine}'\n`);
    const res = spawnSync("/bin/bash", [LAN_SCRIPT, "status"], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME_CONNECT_ROOT: dir,
        LAN_UNAME_S: "Linux",
        IP_BIN: fakeIp,
        NC_BIN: "/nonexistent/nc",
      },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "lan=unproven", `expected unproven for: ${routeLine}`);
  }
});

test("mac.sh supports LAN-only mac-tunnel.env without relay credentials, while relay mode fails cleanly", (t) => {
  const dir = makeTempFixture(t);
  const keyPath = join(dir, ".ssh", "home-mac-lan_ed25519");
  writeFileSync(keyPath, "dummy-private-key-placeholder\n");
  chmodSync(keyPath, 0o600);
  writeFileSync(
    join(dir, "config", "mac-tunnel.env"),
    "HOME_MAC_LAN_HOST=192.168.31.75\nHOME_MAC_USER=zhanghaiyang\nHOME_MAC_IDENTITY=.ssh/home-mac-lan_ed25519\n",
  );

  const fakeSsh = join(dir, "bin", "ssh");
  writeExecutable(
    fakeSsh,
    "#!/usr/bin/env bash\nprintf 'ssh-args:%s\\n' \"$*\"\n",
  );

  const env = {
    ...process.env,
    HOME_CONNECT_ROOT: dir,
    PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
  };

  const lanCheck = spawnSync("/bin/bash", [MAC_SCRIPT, "lan-check"], {
    encoding: "utf8",
    env,
  });
  assert.equal(lanCheck.status, 0, lanCheck.stderr);
  assert.match(lanCheck.stdout, /zhanghaiyang@192\.168\.31\.75 hostname/);

  const lanSh = spawnSync("/bin/bash", [MAC_SCRIPT, "lan", "sh", "echo ok"], {
    encoding: "utf8",
    env,
  });
  assert.equal(lanSh.status, 0, lanSh.stderr);
  assert.match(lanSh.stdout, /zhanghaiyang@192\.168\.31\.75 echo ok/);

  const relayCheck = spawnSync("/bin/bash", [MAC_SCRIPT, "--check"], {
    encoding: "utf8",
    env,
  });
  assert.notEqual(relayCheck.status, 0);
  assert.match(relayCheck.stderr, /REMOTE_PORT must be numeric/);
});

test("mac.sh lan-probe and execRemote('mac') use Mac LAN even when Windows LAN port is down (5090D in Linux mode)", async (t) => {
  const { server: macServer, port: macPort } = await listenEphemeral();
  t.after(() => macServer.close());
  // 分配并立即关闭一个未监听端口，模拟 Windows 22222 关闭（5090D 启动为 Linux）
  const { server: closedServer, port: closedWinPort } = await listenEphemeral();
  await new Promise((r) => closedServer.close(r));

  const sandbox = mkdtempSync(join(tmpdir(), "home-connect-mac-lan-probe-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const rootDir = join(sandbox, "plugins", "home-connect");
  const cfgDir = join(rootDir, "config");
  const sshDir = join(rootDir, ".ssh");
  const binDir = join(sandbox, "bin");
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(sshDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const keyPath = join(sshDir, "home-mac-lan_ed25519");
  writeFileSync(keyPath, "dummy-private-key-placeholder\n");
  chmodSync(keyPath, 0o600);
  writeFileSync(
    join(cfgDir, "lan.env"),
    `LAN_HOST=127.0.0.1\nLAN_CIDR=127.0.0.0/8\nLAN_WINDOWS_SSH_PORT=${closedWinPort}\n`,
  );
  writeFileSync(
    join(cfgDir, "mac-tunnel.env"),
    [
      "HOME_MAC_LAN_HOST=127.0.0.1",
      `HOME_MAC_LAN_PORT=${macPort}`,
      "HOME_MAC_USER=zhanghaiyang",
      "HOME_MAC_IDENTITY=.ssh/home-mac-lan_ed25519",
    ].join("\n") + "\n",
  );

  const fakeIp = join(binDir, "ip");
  writeExecutable(fakeIp, "#!/usr/bin/env bash\necho '127.0.0.1 dev eno1 src 127.0.0.2 uid 1000'\n");
  const fakeSsh = join(binDir, "ssh");
  writeExecutable(fakeSsh, "#!/usr/bin/env bash\necho \"mac-ok:$*\"\n");

  const env = {
    ...process.env,
    HOME_CONNECT_ROOT: rootDir,
    HARNESS_CONFIG_ROOT: sandbox,
    LAN_UNAME_S: "Linux",
    IP_BIN: fakeIp,
    NC_BIN: "/nonexistent/nc",
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
  };

  // 全局 lan.sh status 仍返回 unproven（Windows 未开机）
  const lanRes = spawnSync("/bin/bash", [LAN_SCRIPT, "status"], { encoding: "utf8", env });
  assert.equal(lanRes.status, 0, lanRes.stderr);
  assert.equal(lanRes.stdout.trim(), "lan=unproven");

  // mac.sh lan-probe 应独立识别 Mac LAN 可达
  const probeRes = spawnSync("/bin/bash", [MAC_SCRIPT, "lan-probe"], { encoding: "utf8", env });
  assert.equal(probeRes.status, 0, probeRes.stderr);
  assert.equal(probeRes.stdout.trim(), "tcp=reachable");

  // connection.ts execRemote("mac") 应走 lan 通道而非回退 relay
  const connUrl = pathToFileURL(join(ROOT, "plugins", "home-connect", "src", "connection.ts")).href;
  const childRes = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        import assert from "node:assert/strict";
        import { execRemote, isMacLan } from ${JSON.stringify(connUrl)};
        assert.equal(await isMacLan(), true);
        const r = await execRemote("mac", "hostname", 5);
        assert.equal(r.channel, "lan");
        assert.equal(r.result.code, 0);
        assert.match(r.result.stdout, /zhanghaiyang@127\\.0\\.0\\.1/);
      `,
    ],
    { encoding: "utf8", env },
  );
  assert.equal(childRes.status, 0, `execRemote('mac') subprocess failed:\n${childRes.stderr}`);
});
