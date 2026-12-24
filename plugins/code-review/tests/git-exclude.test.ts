// Task 4：diff / audit 双模式安全排除透出（classifyExclusion 优先级 + rename oldPath + 大文件 statSync 预检）
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  DEFAULT_GENERATED_EXCLUDE_GLOBS,
  PROVIDER_DIRECTORY_GLOBS,
  SECRET_EXCLUDE_GLOBS,
  classifyExclusion,
  listAuditFiles,
  listAuditFilesWithExclusions,
  listDiffFiles,
  listDiffFilesWithExclusions,
  resolveGitRefs,
} from "../src/git.ts";
import { MAX_SNAPSHOT_BYTES } from "../src/types.ts";

const SECRET_PATHS = [
  ".env",
  ".env.local",
  "config/prod.env",
  "keys/id_rsa",
  "deploy/cert.pem",
  "android/app.jks",
  "iOS/GoogleService-Info.plist",
  "gcp/service-account-dev.json",
  ".aws/credentials",
];

const PROVIDER_PATHS = ["node_modules/pkg/index.js", "ios/Pods/Foo/Bar.m", "entry/oh_modules/x.ets", "vendor/a.go", "target/app.jar"];

test("secret_exclude / provider_directory 即使 includePaths 显式包含也不可绕过", () => {
  for (const p of SECRET_PATHS) {
    assert.equal(classifyExclusion(p, { includePaths: [p] }), "secret_exclude", p);
    assert.equal(classifyExclusion(p), "secret_exclude", p);
  }
  for (const p of PROVIDER_PATHS) {
    assert.equal(classifyExclusion(p, { includePaths: [p.split("/")[0]] }), "provider_directory", p);
    assert.equal(classifyExclusion(p), "provider_directory", p);
  }
  // 根锚定：嵌套源码目录 target 不算 provider 目录
  assert.equal(classifyExclusion("src/target/codegen.cpp"), null);
  assert.equal(classifyExclusion("app/vendor/a.go"), null);
  // 深匹配：任意层级的 node_modules
  assert.equal(classifyExclusion("packages/x/node_modules/y/index.js"), "provider_directory");
});

test("词表覆盖：.env / *.env / 密钥证书 / 云凭据 / 根锚定 provider 目录", () => {
  for (const p of [".npmrc", ".netrc", "a/id_ed25519", "b/release.keystore", "c/profile.mobileprovision", "d/x.ppk", "e/y.asc", ".ssh/id_rsa", ".aws/config"]) {
    assert.equal(classifyExclusion(p), "secret_exclude", p);
  }
  for (const p of ["__pycache__/m.pyc", ".venv/lib/x.py", "svc/.terraform/state", "a/Pods/B/c.swift"]) {
    assert.equal(classifyExclusion(p), "provider_directory", p);
  }
  assert.ok(PROVIDER_DIRECTORY_GLOBS.includes("target/**") && PROVIDER_DIRECTORY_GLOBS.includes("**/node_modules/**"));
  assert.ok(SECRET_EXCLUDE_GLOBS.includes(".env") && SECRET_EXCLUDE_GLOBS.includes("id_rsa*"));
  assert.ok(DEFAULT_GENERATED_EXCLUDE_GLOBS.includes("package-lock.json"));
});

test("生成物/锁文件为 default_path，可被显式 includePaths 拯回", () => {
  for (const p of ["package-lock.json", "pkg/api.pb.go", "static/bundle.min.js", "src/foo.generated.ts"]) {
    assert.equal(classifyExclusion(p), "default_path", p);
    assert.equal(classifyExclusion(p, { includePaths: [p] }), null, p);
    assert.equal(classifyExclusion(p, { includePaths: [p.split("/")[0]] }), null, p);
  }
});

test("测试文件默认不排除", () => {
  for (const p of ["src/foo.test.ts", "test/BarTest.java", "pkg/baz_test.go", "a/__tests__/x.spec.ts", "c/integration_test.py"]) {
    assert.equal(classifyExclusion(p), null, p);
  }
});

test("优先级：安全排除 > user_exclude > default_path > 大小限制 > binary", () => {
  assert.equal(classifyExclusion(".env", { userExcludeGlobs: ["src/**"], includePaths: [".env"], isBinary: true, byteSize: 99 }), "secret_exclude");
  assert.equal(classifyExclusion("src/a.ts", { userExcludeGlobs: ["src/**"], includePaths: ["src/a.ts"] }), "user_exclude");
  assert.equal(classifyExclusion("src/a.ts", { userExcludeGlobs: ["src/**"] }), "user_exclude");
  assert.equal(classifyExclusion("package-lock.json", { userExcludeGlobs: ["src/**"] }), "default_path");
  assert.equal(classifyExclusion("package-lock.json", { includePaths: ["package-lock.json"], byteSize: MAX_SNAPSHOT_BYTES + 1 }), "too_large");
  assert.equal(classifyExclusion("src/a.ts", { byteSize: MAX_SNAPSHOT_BYTES + 1 }), "too_large");
  assert.equal(classifyExclusion("src/a.ts", { byteSize: MAX_SNAPSHOT_BYTES + 1, isUntracked: true }), "snapshot_size_limit");
  assert.equal(classifyExclusion("src/a.ts", { byteSize: MAX_SNAPSHOT_BYTES }), null);
  assert.equal(classifyExclusion("src/a.ts", { isBinary: true }), "binary");
  assert.equal(classifyExclusion("src/a.ts", { byteSize: MAX_SNAPSHOT_BYTES + 1, isBinary: true }), "too_large");
});

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cr-exclude-"));
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  // 屏蔽全局/系统 gitignore（如 node_modules），保证 ls-files --exclude-standard 行为确定
  writeFileSync(join(dir, ".git", "empty-excludes"), "\n");
  git(dir, ["config", "core.excludesFile", join(dir, ".git", "empty-excludes")]);
  mkdirSync(join(dir, "config"));
  writeFileSync(join(dir, ".env.prod"), "TOKEN=old\n");
  writeFileSync(join(dir, "a.txt"), "base\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
  writeFileSync(join(dir, "a.txt"), "changed\n");
  return dir;
}

test("listDiffFilesWithExclusions：rename 旧路径命中 secret 时排除并记录 excluded", () => {
  const dir = makeTempRepo();
  try {
    git(dir, ["mv", ".env.prod", "config/prod.env"]);
    const refs = resolveGitRefs(dir);
    const r = listDiffFilesWithExclusions(dir, refs);
    assert.ok(r.included.some((e) => e.path === "a.txt"));
    assert.ok(!r.included.some((e) => e.path === "config/prod.env"));
    const hit = r.excluded.find((e) => e.path === "config/prod.env");
    assert.ok(hit, JSON.stringify(r.excluded));
    assert.equal(hit.reason, "secret_exclude");
    // includePaths 显式要求也不放行
    const r2 = listDiffFilesWithExclusions(dir, refs, { includePaths: ["config"] });
    assert.ok(!r2.included.some((e) => e.path === "config/prod.env"));
    assert.ok(r2.excluded.some((e) => e.reason === "secret_exclude"));
    // 范围外文件不进入 excluded
    assert.ok(!r2.excluded.some((e) => e.path === "a.txt"));
    // 向后兼容包装
    assert.deepEqual(listDiffFiles(dir, refs).map((e) => e.path), r.included.map((e) => e.path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listDiffFilesWithExclusions：rename 新路径命中 default_path 时旧路径的 secret_exclude 不得被 ?? 短路掩盖", () => {
  const dir = makeTempRepo();
  try {
    mkdirSync(join(dir, "static"));
    git(dir, ["mv", ".env.prod", "static/bundle.min.js"]);
    const refs = resolveGitRefs(dir);
    // 新路径是生成物（default_path），旧路径是机密文件：排除原因必须是 secret_exclude
    const r = listDiffFilesWithExclusions(dir, refs);
    assert.ok(!r.included.some((e) => e.path === "static/bundle.min.js"));
    assert.equal(r.excluded.find((e) => e.path === "static/bundle.min.js")?.reason, "secret_exclude");
    // includePaths 显式包含新路径可捞回 default_path，但绝不能捞回旧路径的机密排除
    const r2 = listDiffFilesWithExclusions(dir, refs, { includePaths: ["static"] });
    assert.ok(!r2.included.some((e) => e.path === "static/bundle.min.js"), JSON.stringify(r2.included));
    assert.equal(r2.excluded.find((e) => e.path === "static/bundle.min.js")?.reason, "secret_exclude");
    // 反向：旧路径是生成物、新路径是机密 → 同样 secret_exclude（既有行为保持）
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listDiffFilesWithExclusions：committed 模式对 tracked 超限 blob 预检对象大小并按 too_large 排除", () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(join(dir, "big.txt"), Buffer.alloc(MAX_SNAPSHOT_BYTES + 1, 0x61));
    writeFileSync(join(dir, "small.txt"), "small\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "big"]);
    const refs = resolveGitRefs(dir, { base: "HEAD~1", head: "HEAD" });
    assert.equal(refs.isWorkingTree, false);
    const r = listDiffFilesWithExclusions(dir, refs);
    assert.ok(r.included.some((e) => e.path === "small.txt"), JSON.stringify(r.included));
    assert.ok(!r.included.some((e) => e.path === "big.txt"));
    assert.equal(r.excluded.find((e) => e.path === "big.txt")?.reason, "too_large");
    assert.ok(!r.excluded.some((e) => e.path === "small.txt"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listDiffFilesWithExclusions：指向仓外的未跟踪软链（文件/目录）被跳过，不让 inventory 崩溃", () => {
  const dir = makeTempRepo();
  const outside = mkdtempSync(join(tmpdir(), "cr-exclude-outside-"));
  try {
    writeFileSync(join(outside, "secret.ts"), "export const token = 'leak';\n");
    mkdirSync(join(outside, "srcdir"));
    symlinkSync(join(outside, "secret.ts"), join(dir, "link-file.ts"));
    symlinkSync(join(outside, "srcdir"), join(dir, "link-dir"));
    const r = listDiffFilesWithExclusions(dir, resolveGitRefs(dir));
    const paths = r.included.map((e) => e.path);
    assert.ok(paths.includes("a.txt"), paths.join(","));
    assert.ok(!paths.includes("link-file.ts") && !paths.includes("link-dir"), paths.join(","));
    assert.ok(!r.excluded.some((e) => e.path.startsWith("link-")), JSON.stringify(r.excluded));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("listDiffFilesWithExclusions：untracked 超限文件在 statSync 阶段排除", () => {
  const dir = makeTempRepo();
  try {
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "x\n");
    writeFileSync(join(dir, "big.bin"), Buffer.alloc(MAX_SNAPSHOT_BYTES + 1, 0x61));
    writeFileSync(join(dir, "package-lock.json"), "{}\n");
    const r = listDiffFilesWithExclusions(dir, resolveGitRefs(dir));
    const reasons = new Map(r.excluded.map((e) => [e.path, e.reason]));
    assert.equal(reasons.get("big.bin"), "snapshot_size_limit");
    assert.equal(reasons.get("node_modules/pkg/index.js"), "provider_directory");
    assert.equal(reasons.get("package-lock.json"), "default_path");
    assert.ok(!r.included.some((e) => e.path === "big.bin"));
    assert.ok(r.included.some((e) => e.path === "a.txt"));
    // 旧包装同样不透出超限文件
    assert.ok(!listDiffFiles(dir, resolveGitRefs(dir)).some((e) => e.path === "big.bin"));
    // includePaths 请求 node_modules 也不放行
    const r2 = listDiffFilesWithExclusions(dir, resolveGitRefs(dir), { includePaths: ["node_modules"] });
    assert.equal(r2.included.length, 0);
    assert.deepEqual(r2.excluded.map((e) => e.reason), ["provider_directory"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listAuditFilesWithExclusions：强制排除 .env 与 node_modules，范围外不记 excluded", () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(join(dir, ".env"), "A=1\n");
    mkdirSync(join(dir, "node_modules", "p"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "p", "i.js"), "1\n");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "b.ts"), "export {}\n");
    writeFileSync(join(dir, "package-lock.json"), "{}\n");
    const all = listAuditFilesWithExclusions(dir);
    const paths = all.included.map((e) => e.path);
    assert.ok(paths.includes("src/b.ts") && paths.includes("a.txt"));
    assert.ok(!paths.includes(".env") && !paths.some((p) => p.startsWith("node_modules/")));
    assert.ok(!paths.includes("package-lock.json"));
    const reasons = new Map(all.excluded.map((e) => [e.path, e.reason]));
    assert.equal(reasons.get(".env"), "secret_exclude");
    assert.equal(reasons.get("node_modules/p/i.js"), "provider_directory");
    assert.equal(reasons.get("package-lock.json"), "default_path");
    // includePaths 显式请求
    const forced = listAuditFilesWithExclusions(dir, { includePaths: [".env", "node_modules", "package-lock.json"] });
    assert.deepEqual(forced.included.map((e) => e.path), ["package-lock.json"]);
    assert.deepEqual(forced.excluded.map((e) => [e.path, e.reason]).sort(), [[".env", "secret_exclude"], ["node_modules/p/i.js", "provider_directory"]]);
    assert.ok(!forced.excluded.some((e) => e.path === "a.txt" || e.path === "src/b.ts"));
    assert.deepEqual(listAuditFiles(dir).map((e) => e.path), all.included.map((e) => e.path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
