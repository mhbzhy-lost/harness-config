import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import {
  BUILTIN_WORKER_PROFILES,
  DEFAULT_HEADLESS_EXCLUDED_SKILLS,
  DEFAULT_WORKER_PROFILE,
  FALLBACK_LEGACY_PROFILE,
  discoverProjectSkillPaths,
  formatProfilesCatalogForToolDescription,
  parseConfigProfiles,
  resolveProfileSkillPlan,
  resolveWorkerProfile,
  resolveWorkerProfiles,
  validateWorkerProfileName,
} from "../plugins/pi-worker/src/profiles.ts";

const BUILTIN_NAMES = ["coding", "reviewer", "browser", "home-media", "full"];

/** 写入一个带 frontmatter 的技能目录（name 缺省取目录名） */
function writeSkill(dir, name = basename(dir)) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: test skill ${name}\n---\n\n# ${name}\n`,
    "utf8",
  );
}

/** 隔离沙箱：伪造 HOME / agentDir / pluginsHome / 带 .git 的 repoRoot，并返回注入参数 */
function makeSandbox(prefix = "pi-worker-profiles-") {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(base, "home");
  const agentDir = join(homeDir, ".pi", "agent");
  const pluginsHome = join(homeDir, ".agents", "plugins");
  const repoRoot = join(base, "repo");
  for (const dir of [homeDir, agentDir, pluginsHome, repoRoot]) {
    mkdirSync(dir, { recursive: true });
  }
  mkdirSync(join(repoRoot, ".git"), { recursive: true });
  const settingsPath = join(agentDir, "settings.json");
  const options = { homeDir, agentDir, pluginsHome, settingsPath, repoRoot, env: {} };
  const cleanup = () => rmSync(base, { recursive: true, force: true });
  return { base, homeDir, agentDir, pluginsHome, repoRoot, settingsPath, options, cleanup };
}

const realPaths = (paths) => paths.map((p) => realpathSync(p));
const realSet = (paths) => new Set(realPaths(paths));

test("内置 profile 矩阵符合 Route 1 校准", () => {
  assert.equal(DEFAULT_WORKER_PROFILE, "coding");
  assert.equal(FALLBACK_LEGACY_PROFILE, "full");
  assert.deepEqual([...DEFAULT_HEADLESS_EXCLUDED_SKILLS], [
    "pi-worker",
    "pi-worker-monitor",
    "pi-subagents",
    "council-mode",
  ]);
  assert.deepEqual(Object.keys(BUILTIN_WORKER_PROFILES), BUILTIN_NAMES);

  const coding = BUILTIN_WORKER_PROFILES.coding;
  assert.equal(coding.name, "coding");
  assert.equal(coding.builtin, true);
  assert.equal(coding.skills, "all");
  assert.deepEqual(coding.excludeSkills, [...DEFAULT_HEADLESS_EXCLUDED_SKILLS]);
  assert.equal(coding.includeProjectSkills, true);
  assert.equal(coding.mcpServers, "all");
  assert.equal(coding.defaultReadOnly, false);
  assert.equal(coding.defaultTier, undefined);
  // 描述说明用途为通用编码/探索/测试
  assert.match(coding.description, /编码/);
  assert.match(coding.description, /测试/);

  const reviewer = BUILTIN_WORKER_PROFILES.reviewer;
  assert.deepEqual(reviewer.skills, ["code-review"]);
  assert.deepEqual(reviewer.excludeSkills, []);
  assert.equal(reviewer.includeProjectSkills, true);
  assert.deepEqual(reviewer.mcpServers, ["code-review__code-review"]);
  assert.equal(reviewer.defaultTier, "heavy");
  assert.equal(reviewer.defaultReadOnly, true);
  // 描述给出负向边界：仅只读审查、不改代码
  assert.match(reviewer.description, /只读/);
  assert.match(reviewer.description, /不改|不修改/);

  const browser = BUILTIN_WORKER_PROFILES.browser;
  assert.deepEqual(browser.skills, ["playwright"]);
  assert.equal(browser.includeProjectSkills, false);
  assert.deepEqual(browser.mcpServers, ["playwright__playwright"]);

  const homeMedia = BUILTIN_WORKER_PROFILES["home-media"];
  assert.deepEqual(homeMedia.skills, ["home-connect", "comfyui", "comfyui-download"]);
  assert.equal(homeMedia.includeProjectSkills, false);
  assert.deepEqual(homeMedia.mcpServers, ["home-connect__home", "home-connect__comfyui"]);

  const full = BUILTIN_WORKER_PROFILES.full;
  assert.equal(full.skills, "all");
  assert.deepEqual(full.excludeSkills, []);
  assert.equal(full.mcpServers, "all");

  for (const name of BUILTIN_NAMES) {
    const profile = BUILTIN_WORKER_PROFILES[name];
    assert.equal(profile.name, name);
    assert.equal(profile.builtin, true);
    assert.ok(profile.description.length > 0, `${name} 必须有描述`);
    assert.ok(Array.isArray(profile.skillRoots));
  }
});

test("validateWorkerProfileName 仅接受小写字母数字与 - _ . 组成的角色名", () => {
  assert.equal(validateWorkerProfileName("reviewer"), "reviewer");
  assert.equal(validateWorkerProfileName(" home-media "), "home-media");
  assert.equal(validateWorkerProfileName(undefined), undefined);
  assert.equal(validateWorkerProfileName(""), undefined);
  assert.equal(validateWorkerProfileName("Reviewer"), undefined);
  assert.equal(validateWorkerProfileName("with space"), undefined);
  assert.equal(validateWorkerProfileName("a/b"), undefined);
  assert.equal(validateWorkerProfileName("-lead"), undefined);
  assert.equal(validateWorkerProfileName(42), undefined);
});

test("parseConfigProfiles 接受自定义角色（~/ 展开）与内置 coding 部分覆写", () => {
  const parsed = parseConfigProfiles(
    {
      "example-specialist": {
        description: "示例角色",
        skills: ["alpha", " beta "],
        skillRoots: ["~/role-skills", " /abs/root "],
        excludeSkills: ["pi-worker"],
        includeProjectSkills: true,
        mcpServers: [],
        defaultTier: "heavy",
        defaultReadOnly: true,
        appendPrompt: "只做某一领域。",
      },
      coding: {
        excludeSkills: ["extra-noisy"],
      },
    },
    "config.json profiles",
    { homeDir: "/tmp/home-x" },
  );
  assert.deepEqual(parsed, {
    "example-specialist": {
      description: "示例角色",
      skills: ["alpha", "beta"],
      skillRoots: ["/tmp/home-x/role-skills", "/abs/root"],
      excludeSkills: ["pi-worker"],
      includeProjectSkills: true,
      mcpServers: [],
      defaultTier: "heavy",
      defaultReadOnly: true,
      appendPrompt: "只做某一领域。",
    },
    coding: { excludeSkills: ["extra-noisy"] },
  });
  assert.deepEqual(parseConfigProfiles(undefined), {});
  assert.deepEqual(parseConfigProfiles(null), {});
  // 内置角色覆写可不写 description；skills: "all" 与 mcpServers: "all" 均合法
  assert.deepEqual(parseConfigProfiles({ full: { skills: "all", mcpServers: "all" } }), {
    full: { skills: "all", mcpServers: "all" },
  });
});

test("parseConfigProfiles 拒绝非法角色名、缺描述与非法字段类型", () => {
  assert.throws(() => parseConfigProfiles([]), /JSON 对象/);
  assert.throws(() => parseConfigProfiles("x"), /JSON 对象/);
  assert.throws(() => parseConfigProfiles({ Reviewer: { description: "x" } }), /角色名非法/);
  assert.throws(() => parseConfigProfiles({ "with space": { description: "x" } }), /角色名非法/);
  assert.throws(() => parseConfigProfiles({ "a/b": { description: "x" } }), /角色名非法/);
  assert.throws(() => parseConfigProfiles({ custom: {} }), /description/);
  assert.throws(() => parseConfigProfiles({ custom: { description: "   " } }), /description/);
  assert.throws(() => parseConfigProfiles({ custom: { description: 42 } }), /description/);
  assert.throws(() => parseConfigProfiles({ custom: "not-object" }), /JSON 对象/);
  assert.throws(() => parseConfigProfiles({ custom: { description: "x", skills: 123 } }), /skills/);
  assert.throws(() => parseConfigProfiles({ custom: { description: "x", skills: [""] } }), /skills/);
  assert.throws(() => parseConfigProfiles({ custom: { description: "x", skills: [1] } }), /skills/);
  assert.throws(() => parseConfigProfiles({ coding: { excludeSkills: "pi-worker" } }), /excludeSkills/);
  assert.throws(() => parseConfigProfiles({ coding: { excludeSkills: [""] } }), /excludeSkills/);
  assert.throws(() => parseConfigProfiles({ coding: { mcpServers: {} } }), /mcpServers/);
  assert.throws(() => parseConfigProfiles({ coding: { mcpServers: [1] } }), /mcpServers/);
  assert.throws(() => parseConfigProfiles({ coding: { defaultTier: "ultra" } }), /defaultTier/);
  assert.throws(() => parseConfigProfiles({ coding: { defaultReadOnly: "yes" } }), /defaultReadOnly/);
  assert.throws(() => parseConfigProfiles({ coding: { includeProjectSkills: 1 } }), /includeProjectSkills/);
  assert.throws(() => parseConfigProfiles({ coding: { skillRoots: ["~/x"], extra: 1 } }), /extra/);
  assert.throws(() => parseConfigProfiles({ coding: { appendPrompt: "" } }), /appendPrompt/);
});

test("resolveWorkerProfiles 合并内置与自定义：内置覆写保留未指定字段且 excludeSkills 取并集", () => {
  const resolved = resolveWorkerProfiles({
    coding: { excludeSkills: ["extra-noisy"] },
    "example-specialist": {
      description: "示例角色",
      skills: ["alpha"],
      mcpServers: [],
      defaultTier: "heavy",
      defaultReadOnly: true,
      appendPrompt: "只做某一领域。",
    },
  });
  assert.deepEqual(Object.keys(resolved), [...BUILTIN_NAMES, "example-specialist"]);

  assert.equal(resolved.coding.builtin, true);
  assert.equal(resolved.coding.skills, "all");
  assert.equal(resolved.coding.mcpServers, "all");
  assert.equal(resolved.coding.includeProjectSkills, true);
  assert.equal(resolved.coding.defaultReadOnly, false);
  assert.equal(resolved.coding.description, BUILTIN_WORKER_PROFILES.coding.description);
  assert.deepEqual(resolved.coding.excludeSkills, [...DEFAULT_HEADLESS_EXCLUDED_SKILLS, "extra-noisy"]);

  // 自定义角色：非内置、缺省字段按最小权限收敛（不加载技能/项目技能/MCP）
  assert.deepEqual(resolved["example-specialist"], {
    name: "example-specialist",
    builtin: false,
    description: "示例角色",
    skills: ["alpha"],
    excludeSkills: [],
    includeProjectSkills: false,
    skillRoots: [],
    mcpServers: [],
    defaultTier: "heavy",
    defaultReadOnly: true,
    appendPrompt: "只做某一领域。",
  });

  // 收窄内置 reviewer 的技能白名单时，未指定字段（tier/readOnly/MCP）保持内置值
  const narrowed = resolveWorkerProfiles({ reviewer: { skills: ["code-review", "extra"] } });
  assert.deepEqual(narrowed.reviewer.skills, ["code-review", "extra"]);
  assert.equal(narrowed.reviewer.defaultTier, "heavy");
  assert.equal(narrowed.reviewer.defaultReadOnly, true);
  assert.deepEqual(narrowed.reviewer.mcpServers, ["code-review__code-review"]);

  // 无配置时返回完整内置矩阵
  assert.deepEqual(Object.keys(resolveWorkerProfiles()), BUILTIN_NAMES);
  assert.deepEqual(Object.keys(resolveWorkerProfiles(undefined)), BUILTIN_NAMES);
  assert.equal(resolveWorkerProfiles().coding.builtin, true);
});

test("resolveWorkerProfile 缺省 coding，未知名抛错并列出全部有效角色", () => {
  assert.equal(resolveWorkerProfile(undefined).name, "coding");
  assert.equal(resolveWorkerProfile("  ").name, "coding");
  assert.equal(resolveWorkerProfile("reviewer").defaultReadOnly, true);
  assert.equal(resolveWorkerProfile(" full ", undefined).skills, "all");

  const cfg = { "example-specialist": { description: "x", skills: ["alpha"] } };
  assert.equal(resolveWorkerProfile("example-specialist", cfg).builtin, false);
  assert.throws(
    () => resolveWorkerProfile("nope", cfg),
    (err) =>
      err instanceof Error
      && /nope/.test(err.message)
      && BUILTIN_NAMES.every((name) => err.message.includes(name))
      && err.message.includes("example-specialist"),
  );
  assert.throws(() => resolveWorkerProfile(123, cfg), /profile/);
});

test("discoverProjectSkillPaths 递归发现 git root→cwd 间的 .agents/.pi/.claude 技能", () => {
  const { base, repoRoot, homeDir, agentDir, cleanup } = makeSandbox();
  try {
    writeSkill(join(repoRoot, ".agents", "skills", "foo"));
    writeSkill(join(repoRoot, ".agents", "skills", "group", "bar"));
    writeSkill(join(repoRoot, "sub", ".pi", "skills", "baz"));
    writeSkill(join(repoRoot, "sub", "deep", ".claude", "skills", "qux"));
    // 隐藏目录与 node_modules 内的技能跳过
    writeSkill(join(repoRoot, ".agents", "skills", ".hidden", "sk"));
    writeSkill(join(repoRoot, ".agents", "skills", "node_modules", "pkg", "sk"));
    // 不在 root→cwd 链路上的兄弟目录不发现
    writeSkill(join(repoRoot, "other", ".agents", "skills", "sibling"));
    // git root 之上目录的技能不发现
    writeSkill(join(base, ".agents", "skills", "above"));

    const paths = discoverProjectSkillPaths(join(repoRoot, "sub", "deep"), { homeDir, agentDir });
    const names = paths.map((p) => basename(dirname(p))).sort();
    assert.deepEqual(names, ["bar", "baz", "foo", "qux"]);
    assert.ok(paths.every((p) => p.endsWith("SKILL.md") && p === realpathSync(p)), "返回 canonical SKILL.md 路径");

    // cwd 即 git root：仅 root 层
    const rootOnly = discoverProjectSkillPaths(repoRoot, { homeDir, agentDir }).map((p) => basename(dirname(p)));
    assert.deepEqual(rootOnly.sort(), ["bar", "foo"]);

    // 不存在的目录返回空而不是抛错
    assert.deepEqual(discoverProjectSkillPaths(join(base, "missing"), { homeDir, agentDir }), []);
  } finally {
    cleanup();
  }
});

test("discoverProjectSkillPaths 遇目录软链环安全终止并跟随指向目录的软链一次", () => {
  const { base, repoRoot, homeDir, agentDir, cleanup } = makeSandbox("pi-worker-profiles-cycle-");
  try {
    writeSkill(join(repoRoot, ".agents", "skills", "a"));
    writeSkill(join(base, "outside", "b"));
    symlinkSync(join(base, "outside", "b"), join(repoRoot, ".agents", "skills", "b-link"));
    // 指向上级目录与自身的软链构成环
    symlinkSync(join("..", ".."), join(repoRoot, ".agents", "skills", "loop-up"));
    symlinkSync(".", join(repoRoot, ".agents", "skills", "loop-self"));

    const paths = discoverProjectSkillPaths(repoRoot, { homeDir, agentDir });
    const names = paths.map((p) => basename(dirname(p))).sort();
    assert.deepEqual(names, ["a", "b"]);
  } finally {
    cleanup();
  }
});

test("discoverProjectSkillPaths 严格排除全局 $HOME/.agents/skills、agentDir/skills 与 $HOME/.claude/skills", () => {
  const { base, homeDir, agentDir, cleanup } = makeSandbox("pi-worker-profiles-home-");
  try {
    writeSkill(join(homeDir, ".agents", "skills", "global-a"));
    writeSkill(join(homeDir, ".claude", "skills", "global-b"));
    writeSkill(join(agentDir, "skills", "global-c"));

    // cwd === $HOME（非 git 目录）
    assert.deepEqual(discoverProjectSkillPaths(homeDir, { homeDir, agentDir }), []);

    // $HOME 内的非 git 子目录
    mkdirSync(join(homeDir, "scratch"), { recursive: true });
    assert.deepEqual(discoverProjectSkillPaths(join(homeDir, "scratch"), { homeDir, agentDir }), []);

    // $HOME 自身是 git 仓库且 cwd 在其子目录：git root→cwd 链路覆盖 $HOME，仍须排除全局目录
    mkdirSync(join(homeDir, ".git"), { recursive: true });
    writeSkill(join(homeDir, "proj", ".agents", "skills", "proj-skill"));
    const paths = discoverProjectSkillPaths(join(homeDir, "proj"), { homeDir, agentDir });
    assert.deepEqual(paths.map((p) => basename(dirname(p))), ["proj-skill"]);

    // 自定义 agentDir 恰好落在项目 .pi 下时，其 skills 目录同样排除
    writeSkill(join(base, "repo2", ".pi", "skills", "agent-skill"));
    writeSkill(join(base, "repo2", ".pi", "nested", ".agents", "skills", "ok-skill"));
    mkdirSync(join(base, "repo2", ".git"), { recursive: true });
    const custom = discoverProjectSkillPaths(join(base, "repo2", ".pi", "nested"), {
      homeDir,
      agentDir: join(base, "repo2", ".pi"),
    });
    assert.deepEqual(custom.map((p) => basename(dirname(p))), ["ok-skill"]);

    // 未注入 homeDir/agentDir 时回退到 HOME / PI_CODING_AGENT_DIR 环境变量
    const savedHome = process.env.HOME;
    const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.HOME = join(base, "env-home");
      process.env.PI_CODING_AGENT_DIR = join(base, "env-home", ".pi", "agent");
      writeSkill(join(base, "env-home", ".agents", "skills", "env-global"));
      writeSkill(join(base, "env-home", "work", ".claude", "skills", "env-proj"));
      assert.deepEqual(
        discoverProjectSkillPaths(join(base, "env-home", "work")).map((p) => basename(dirname(p))),
        ["env-proj"],
      );
      assert.deepEqual(discoverProjectSkillPaths(join(base, "env-home")), []);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    }
  } finally {
    cleanup();
  }
});

/** coding denylist 模式共享夹具：覆盖全局根 / settings.json / 仓内 / 插件 / 项目技能 */
function setupDenylistFixture() {
  const sandbox = makeSandbox("pi-worker-profiles-deny-");
  const { homeDir, agentDir, pluginsHome, repoRoot, settingsPath, options } = sandbox;
  writeSkill(join(homeDir, ".agents", "skills", "alpha"));
  // 目录名与 frontmatter name 不一致：排除必须按 name 判断
  writeSkill(join(homeDir, ".agents", "skills", "worker-dir"), "pi-worker");
  writeSkill(join(homeDir, ".agents", "skills", "nested", "deep", "nest"));
  writeSkill(join(homeDir, ".claude", "skills", "beta"));
  writeSkill(join(agentDir, "skills", "gamma"));
  writeSkill(join(homeDir, "settings-skills", "delta"));
  writeFileSync(settingsPath, JSON.stringify({ skills: [join(homeDir, "settings-skills")] }), "utf8");
  writeSkill(join(repoRoot, "skills", "epsilon"));
  writeSkill(join(repoRoot, "skills", "cm"), "council-mode");
  writeSkill(join(pluginsHome, "plug-a", "skills", "zeta"));
  writeSkill(join(repoRoot, "plugins", "plug-b", "skills", "eta"));
  // 同一技能经软链出现在两个插件根：按 realpath 去重
  symlinkSync(join(pluginsHome, "plug-a", "skills", "zeta"), join(repoRoot, "plugins", "plug-b", "skills", "zeta-link"));
  writeSkill(join(repoRoot, ".agents", "skills", "theta"));
  writeSkill(join(repoRoot, ".agents", "skills", "grp", "iota"));
  writeSkill(join(repoRoot, ".pi", "skills", "kappa"));
  writeSkill(join(repoRoot, "sub", ".claude", "skills", "lambda"));
  writeSkill(join(repoRoot, "other", ".agents", "skills", "skip"));
  return { ...sandbox, cwd: join(repoRoot, "sub") };
}

const DENYLIST_EXPECTED = [
  "alpha",
  "nest",
  "beta",
  "gamma",
  "delta",
  "epsilon",
  "zeta",
  "eta",
  "theta",
  "iota",
  "kappa",
  "lambda",
];

test("resolveProfileSkillPlan：full 保持原生发现（无 extraSkills 时零路径）", () => {
  const { cwd, options, cleanup } = setupDenylistFixture();
  try {
    const full = resolveWorkerProfile("full");
    assert.deepEqual(resolveProfileSkillPlan(full, cwd, options), {
      disableDiscovery: false,
      skillPaths: [],
      missingSkills: [],
    });
    // full + extraSkills：仍保留原生发现，仅把额外技能经 --skill 传入
    const withExtra = resolveProfileSkillPlan(full, cwd, { ...options, extraSkills: ["alpha", "ghost"] });
    assert.equal(withExtra.disableDiscovery, false);
    assert.deepEqual(realPaths(withExtra.skillPaths), realPaths([join(options.homeDir, ".agents", "skills", "alpha", "SKILL.md")]));
    assert.deepEqual(withExtra.missingSkills, ["ghost"]);
  } finally {
    cleanup();
  }
});

test("resolveProfileSkillPlan：coding denylist 枚举全局/settings/插件/项目技能并排除禁用名", () => {
  const { cwd, options, cleanup } = setupDenylistFixture();
  try {
    const coding = resolveWorkerProfile("coding");
    const plan = resolveProfileSkillPlan(coding, cwd, options);
    assert.equal(plan.disableDiscovery, true);
    assert.deepEqual(plan.missingSkills, []);

    const expectedDirs = [
      [options.homeDir, ".agents", "skills", "alpha"],
      [options.homeDir, ".agents", "skills", "nested", "deep", "nest"],
      [options.homeDir, ".claude", "skills", "beta"],
      [options.agentDir, "skills", "gamma"],
      [options.homeDir, "settings-skills", "delta"],
      [options.repoRoot, "skills", "epsilon"],
      [options.pluginsHome, "plug-a", "skills", "zeta"],
      [options.repoRoot, "plugins", "plug-b", "skills", "eta"],
      [options.repoRoot, ".agents", "skills", "theta"],
      [options.repoRoot, ".agents", "skills", "grp", "iota"],
      [options.repoRoot, ".pi", "skills", "kappa"],
      [options.repoRoot, "sub", ".claude", "skills", "lambda"],
    ];
    const expected = realSet(expectedDirs.map((parts) => join(...parts, "SKILL.md")));
    const actual = realSet(plan.skillPaths);
    assert.equal(actual.size, plan.skillPaths.length, "按 realpath 去重后无重复");
    assert.deepEqual([...actual].sort(), [...expected].sort());
    for (const path of plan.skillPaths) {
      assert.ok(!path.includes(`${join(options.homeDir, ".agents", "skills", "worker-dir")}`), "禁用名 pi-worker 被排除");
      assert.ok(!path.includes(join("skills", "cm", "SKILL.md")), "禁用名 council-mode 被排除");
      assert.ok(!path.includes(join("other", ".agents")), "链路外目录不发现");
    }

    // extraSkills 显式追加可越过 excludeSkills
    const withExcluded = resolveProfileSkillPlan(coding, cwd, {
      ...options,
      extraSkills: ["pi-worker", "council-mode", join(options.repoRoot, "skills", "epsilon")],
    });
    assert.equal(withExcluded.disableDiscovery, true);
    assert.deepEqual(withExcluded.missingSkills, []);
    const withExcludedSet = realSet(withExcluded.skillPaths);
    assert.equal(withExcludedSet.size, withExcluded.skillPaths.length);
    assert.ok(withExcludedSet.has(realpathSync(join(options.homeDir, ".agents", "skills", "worker-dir", "SKILL.md"))));
    assert.ok(withExcludedSet.has(realpathSync(join(options.repoRoot, "skills", "cm", "SKILL.md"))));
    assert.equal(withExcludedSet.size, expected.size + 2);

    // 关闭项目技能发现后不再包含项目内技能
    const noProject = resolveProfileSkillPlan(
      { ...coding, includeProjectSkills: false },
      cwd,
      options,
    );
    const noProjectNames = noProject.skillPaths.map((p) => basename(dirname(p)));
    for (const name of ["theta", "iota", "kappa", "lambda"]) {
      assert.equal(noProjectNames.includes(name), false, `${name} 不应出现`);
    }
    assert.ok(noProjectNames.includes("alpha"));

    // 自定义 skillRoots 参与枚举
    writeSkill(join(options.homeDir, "extra-root", "sigma"));
    assert.equal(
      realSet(resolveProfileSkillPlan(coding, cwd, options).skillPaths)
        .has(realpathSync(join(options.homeDir, "extra-root", "sigma", "SKILL.md"))),
      false,
      "未声明 skillRoots 时不枚举 extra-root",
    );
    const withRootsAfter = resolveProfileSkillPlan(
      { ...coding, skillRoots: [join(options.homeDir, "extra-root")] },
      cwd,
      options,
    );
    assert.ok(realSet(withRootsAfter.skillPaths).has(realpathSync(join(options.homeDir, "extra-root", "sigma", "SKILL.md"))));
  } finally {
    cleanup();
  }
});

test("resolveProfileSkillPlan：coding denylist 不自动枚举 ~/.agents/role-skills，白名单与 extraSkills 仍可命中", () => {
  const { cwd, options, cleanup } = setupDenylistFixture();
  try {
    const roleSkillFile = join(options.homeDir, ".agents", "role-skills", "solo", "SKILL.md");
    writeSkill(join(options.homeDir, ".agents", "role-skills", "solo"));
    const coding = resolveWorkerProfile("coding");

    // 默认 denylist：role-skills 是隔离目录，不随 skills: "all" 自动扫入
    const plan = resolveProfileSkillPlan(coding, cwd, options);
    assert.equal(plan.disableDiscovery, true);
    assert.equal(realSet(plan.skillPaths).has(realpathSync(roleSkillFile)), false, "coding 默认不加载 role-skills");
    assert.deepEqual(plan.skillPaths.map((p) => basename(dirname(p))).sort(), [...DENYLIST_EXPECTED].sort());

    // 仅当角色自身在 skillRoots 显式声明后才参与枚举
    const withRoots = resolveProfileSkillPlan(
      { ...coding, skillRoots: [join(options.homeDir, ".agents", "role-skills")] },
      cwd,
      options,
    );
    assert.equal(realSet(withRoots.skillPaths).has(realpathSync(roleSkillFile)), true, "skillRoots 显式声明后可枚举");

    // extraSkills 逃生口按需引用 role-skills
    const withExtra = resolveProfileSkillPlan(coding, cwd, { ...options, extraSkills: ["solo"] });
    assert.deepEqual(withExtra.missingSkills, []);
    assert.equal(realSet(withExtra.skillPaths).has(realpathSync(roleSkillFile)), true, "coding + extraSkills 可命中 role-skills");
    assert.equal(withExtra.skillPaths.length, DENYLIST_EXPECTED.length + 1);

    // 白名单角色仍以 role-skills 为搜索根
    const allow = resolveProfileSkillPlan(
      resolveWorkerProfile("solo-role", { "solo-role": { description: "x", skills: ["solo"] } }),
      cwd,
      options,
    );
    assert.deepEqual(realPaths(allow.skillPaths), [realpathSync(roleSkillFile)]);
    assert.deepEqual(allow.missingSkills, []);

    // full + extraSkills 同样可按需引用 role-skills（保持原生发现）
    const fullExtra = resolveProfileSkillPlan(resolveWorkerProfile("full"), cwd, { ...options, extraSkills: ["solo"] });
    assert.equal(fullExtra.disableDiscovery, false);
    assert.deepEqual(realPaths(fullExtra.skillPaths), [realpathSync(roleSkillFile)]);
  } finally {
    cleanup();
  }
});

test("resolveProfileSkillPlan：coding 模式尊重 HOME / PI_CODING_AGENT_DIR / AGENT_PLUGINS_HOME 环境变量", () => {
  const { cwd, homeDir, agentDir, pluginsHome, repoRoot, cleanup } = setupDenylistFixture();
  try {
    const coding = resolveWorkerProfile("coding");
    const plan = resolveProfileSkillPlan(coding, cwd, {
      repoRoot,
      env: { HOME: homeDir, PI_CODING_AGENT_DIR: agentDir, AGENT_PLUGINS_HOME: pluginsHome },
    });
    assert.equal(plan.disableDiscovery, true);
    assert.deepEqual(plan.missingSkills, []);
    const dirs = plan.skillPaths.map((p) => basename(dirname(p))).sort();
    assert.deepEqual(dirs, [...DENYLIST_EXPECTED].sort());
  } finally {
    cleanup();
  }
});

test("resolveProfileSkillPlan：allowlist 模式按根顺序解析、追加 extraSkills 与项目技能并按 realpath 去重", () => {
  const { base, homeDir, agentDir, pluginsHome, repoRoot, options, cleanup } = makeSandbox("pi-worker-profiles-allow-");
  try {
    writeSkill(join(pluginsHome, "code-review", "skills", "code-review"));
    writeSkill(join(pluginsHome, "playwright", "skills", "playwright"));
    writeSkill(join(repoRoot, "skills", "writing-plans"));
    writeSkill(join(repoRoot, ".agents", "skills", "proj-a"));
    writeSkill(join(repoRoot, ".agents", "skills", "grp", "proj-b"));
    writeSkill(join(homeDir, ".agents", "skills", "unrelated"));

    const cwd = join(repoRoot, "sub");
    mkdirSync(cwd, { recursive: true });
    const reviewer = resolveWorkerProfile("reviewer");
    const plan = resolveProfileSkillPlan(reviewer, cwd, {
      ...options,
      extraSkills: ["writing-plans", "ghost", join(repoRoot, "skills", "writing-plans")],
    });
    assert.equal(plan.disableDiscovery, true);
    assert.deepEqual(plan.missingSkills, ["ghost"]);
    // 项目技能按目录名排序递归：grp/proj-b 先于 proj-a
    assert.deepEqual(
      plan.skillPaths.map((p) => basename(dirname(p))),
      ["code-review", "writing-plans", "proj-b", "proj-a"],
      "allowlist → extraSkills → 项目技能，且同名 realpath 去重",
    );
    assert.ok(!plan.skillPaths.some((p) => p.includes("unrelated")));
    assert.ok(!plan.skillPaths.some((p) => p.includes("playwright")));

    // 不含项目技能的窄角色
    const browser = resolveWorkerProfile("browser");
    const browserPlan = resolveProfileSkillPlan(browser, cwd, options);
    assert.deepEqual(browserPlan.skillPaths.map((p) => basename(dirname(p))), ["playwright"]);
    assert.deepEqual(browserPlan.missingSkills, []);

    // 白名单中找不到的名字进入 missingSkills，已找到的仍返回
    const custom = resolveWorkerProfile("spec", {
      spec: { description: "x", skills: ["code-review", "no-such-skill"] },
    });
    const customPlan = resolveProfileSkillPlan(custom, cwd, options);
    assert.deepEqual(customPlan.skillPaths.map((p) => basename(dirname(p))), ["code-review"]);
    assert.deepEqual(customPlan.missingSkills, ["no-such-skill"]);

    // 根顺序：profile.skillRoots → ~/.agents/role-skills → ~/.agents/skills
    writeSkill(join(base, "prio", "dup"));
    writeSkill(join(homeDir, ".agents", "role-skills", "dup"));
    writeSkill(join(homeDir, ".agents", "skills", "dup"));
    const fromRoleSkills = resolveProfileSkillPlan(
      resolveWorkerProfile("dup-role", { "dup-role": { description: "x", skills: ["dup"] } }),
      cwd,
      options,
    );
    assert.equal(
      realPaths(fromRoleSkills.skillPaths)[0],
      realpathSync(join(homeDir, ".agents", "role-skills", "dup", "SKILL.md")),
      "role-skills 优先于 ~/.agents/skills",
    );
    const fromSkillRoots = resolveProfileSkillPlan(
      resolveWorkerProfile("dup-role", {
        "dup-role": { description: "x", skills: ["dup"], skillRoots: [join(base, "prio")] },
      }),
      cwd,
      options,
    );
    assert.equal(
      realPaths(fromSkillRoots.skillPaths)[0],
      realpathSync(join(base, "prio", "dup", "SKILL.md")),
      "profile.skillRoots 优先于 role-skills",
    );

    // 相对 cwd 的显式路径也可作为 extraSkills
    const relPlan = resolveProfileSkillPlan(browser, cwd, { ...options, extraSkills: [join("..", "skills", "writing-plans")] });
    assert.deepEqual(
      relPlan.skillPaths.map((p) => basename(dirname(p))),
      ["playwright", "writing-plans"],
    );
  } finally {
    cleanup();
  }
});

test("formatProfilesCatalogForToolDescription 输出紧凑目录并做长度与换行净化", () => {
  const catalog = formatProfilesCatalogForToolDescription(resolveWorkerProfiles());
  assert.match(catalog, /- coding \(默认\)/);
  assert.match(catalog, /reviewer[^\n]*\[tier=heavy, readOnly\]/);
  assert.equal(catalog.includes("\r"), false);
  assert.ok(!/\n\s*\n/.test(catalog), "单块无空行");
  assert.ok(catalog.length <= 1500);
  assert.equal(formatProfilesCatalogForToolDescription({}), "");

  const dirty = formatProfilesCatalogForToolDescription(
    resolveWorkerProfiles({
      "example-specialist": {
        description: "  第一行\n第二行\r\n\n第三行  ",
        defaultTier: "fast",
        defaultReadOnly: false,
      },
    }),
  );
  const dirtyLine = dirty.split("\n").find((line) => line.includes("example-specialist"));
  assert.equal(dirtyLine, "- example-specialist：第一行 第二行 第三行 [tier=fast, 本机自定义]");

  // 单条描述截断到 120 字
  const longDesc = "长".repeat(130);
  const truncated = formatProfilesCatalogForToolDescription(
    resolveWorkerProfiles({ "long-role": { description: longDesc } }),
  );
  const longLine = truncated.split("\n").find((line) => line.includes("long-role"));
  const descPart = longLine.replace(/^- long-role：/, "").replace(/ \[.*\]$/, "");
  assert.equal(descPart.length, 120);
  assert.ok(descPart.endsWith("…"));

  // 总长度上限：大量自定义角色时整体仍 ≤1500 并提示省略
  const many = {};
  for (let i = 0; i < 60; i += 1) {
    many[`role-${i}`] = { description: `角色${i}：` + "描述".repeat(60) };
  }
  const capped = formatProfilesCatalogForToolDescription(resolveWorkerProfiles(many));
  assert.ok(capped.length <= 1500, `catalog length ${capped.length}`);
  assert.match(capped, /省略/);
  assert.ok(capped.includes("coding"));
  assert.equal(capped.includes("role-59"), false);
});
