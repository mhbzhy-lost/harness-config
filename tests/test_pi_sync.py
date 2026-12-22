import json
import os
import pty
import re
import shutil
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]

GLOBAL_SKILLS_ROOTS = [
    ROOT / "skills",
    ROOT / ".agents/skills",
    *[p for p in sorted((ROOT / "plugins").glob("*/skills")) if p.is_dir()],
]


def split_agent_frontmatter(path: Path) -> tuple[str, str]:
    text = path.read_text(encoding="utf-8")
    if not text.startswith("---\n"):
        raise AssertionError(f"{path} 缺少 YAML frontmatter")
    parts = text.split("---", 2)
    if len(parts) != 3:
        raise AssertionError(f"{path} frontmatter 格式错误")
    return parts[1], parts[2]


def frontmatter_scalar(frontmatter: str, key: str) -> str:
    for line in frontmatter.splitlines():
        if line.startswith(f"{key}:"):
            return line[len(key) + 1:].strip()
    raise AssertionError(f"frontmatter 缺少 {key}")


def frontmatter_list(frontmatter: str, key: str) -> list[str]:
    """兼容逗号分隔与 `- item` 块列表两种写法。"""
    lines = frontmatter.splitlines()
    for idx, line in enumerate(lines):
        if line == f"{key}:":
            items: list[str] = []
            for follow in lines[idx + 1:]:
                if follow.startswith("  - "):
                    items.append(follow[4:].strip())
                else:
                    break
            return items
        if line.startswith(f"{key}: ") and line[len(key) + 2:].strip():
            return [item.strip() for item in line[len(key) + 2:].split(",") if item.strip()]
    return []


EVALUATOR_REPORT_SECTIONS = (
    "执行与数据可用性",
    "确定性指标",
    "归因与整改建议",
    "边界与未决",
)


def assert_harness_evaluator_body(testcase: unittest.TestCase, body: str) -> None:
    """三端角色正文共同遵循 Spec §5：先经 shell 解析并校验 EVAL_ROOT，再按需读规程、跑脚本，输出 4 节报告。"""
    testcase.assertIn('EVAL_ROOT="${HARNESS_CONFIG_ROOT:-$HOME/harness-config}/harness-eval"', body)
    testcase.assertIn('test -d "$EVAL_ROOT', body)
    testcase.assertIn('"$EVAL_ROOT/guides/', body)
    testcase.assertIn('node "$EVAL_ROOT/scripts/', body)
    testcase.assertIn("--json", body)
    for title in EVALUATOR_REPORT_SECTIONS:
        testcase.assertIn(title, body, msg=f"报告模板缺少第 {EVALUATOR_REPORT_SECTIONS.index(title) + 1} 节: {title}")
    testcase.assertIn("只读", body)
    testcase.assertIn("密钥", body)


def symlinks_into(root: Path, needle: str) -> list[str]:
    """列出 root 下任意深度软链目标路径中含有 needle 路径分量的软链（按路径段精确匹配，不跟随软链递归）。"""
    offenders: list[str] = []
    if not root.exists():
        return offenders
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        for name in dirnames + filenames:
            full = Path(dirpath) / name
            if not full.is_symlink():
                continue
            target = os.readlink(full)
            if any(needle in c.split(os.sep) for c in (target, os.path.realpath(full))):
                offenders.append(f"{full} -> {target}")
    return offenders


class PiSyncTest(unittest.TestCase):
    def test_every_pi_extension_entry_matches_directory_name(self) -> None:
        ext_root = ROOT / "pi/extensions"
        self.assertTrue(ext_root.is_dir())
        dirs = sorted(p for p in ext_root.iterdir() if p.is_dir())
        self.assertGreaterEqual(len(dirs), 15)
        for ext_dir in dirs:
            entry = ext_dir / f"{ext_dir.name}.ts"
            self.assertTrue(
                entry.is_file(),
                msg=f"扩展 {ext_dir.name} 缺少与扩展名一致的入口文件: {entry}",
            )

    def test_pi_bin_no_longer_ships_managed_binaries(self) -> None:
        self.assertFalse(
            (ROOT / "pi/bin/apply_patch").exists(),
            msg="apply_patch 已改为纯 TS 扩展实现，仓内不再维护二进制",
        )
        for removed in ("fd", "rg"):
            self.assertFalse((ROOT / "pi/bin" / removed).exists(), msg=f"仓内不再维护 {removed}，由 Pi 原生管理")

    def test_pi_settings_template_has_no_machine_specific_fields(self) -> None:
        settings_path = ROOT / "pi/settings.json"
        self.assertTrue(settings_path.is_file())
        data = json.loads(settings_path.read_text(encoding="utf-8"))
        self.assertEqual(data.get("hideThinkingBlock"), True)
        self.assertEqual(data.get("cacheWarming"), "streaming")
        self.assertEqual(data.get("defaultTools"), ["+codemode"])
        self.assertEqual(data.get("npmCommand"), ["npm", "--registry=https://registry.npmjs.org"], msg="模板须锁定 Pi 扩展包安装走官方 npm 源")
        pkgs = data.get("packages")
        self.assertIsInstance(pkgs, list)
        self.assertIn({"source": "npm:@arhen/pi-core-ask@1.1.0", "extensions": []}, pkgs)
        self.assertIn("git:github.com/mhbzhy-lost/pi-dcp@v1.1.1", pkgs)
        for pkg in pkgs:
            src = pkg.get("source") if isinstance(pkg, dict) else pkg
            self.assertIsInstance(src, str)
            self.assertTrue(
                src.startswith(("npm:", "git:")),
                msg=f"模板 packages 只应包含跨机 npm:/git: 声明: {pkg}",
            )
        self.assertNotIn("pi-subagents", settings_path.read_text(encoding="utf-8"), msg="pi-subagents 只能经 launcher 注入交互式会话，不得写入全局模板（pi-worker 会加载）")
        for forbidden in (
            "model",
            "defaultProvider",
            "defaultModel",
            "enabledModels",
            "extensions",
            "skills",
            "deviceId",
            "lastChangelogVersion",
            "theme",
        ):
            self.assertNotIn(forbidden, data, msg=f"模板不应包含本机字段或绝对路径: {forbidden}")

    def test_pi_global_md_naming(self) -> None:
        global_md = ROOT / "pi/GLOBAL.md"
        self.assertTrue(global_md.is_file())
        self.assertFalse((ROOT / "pi/AGENTS.md").exists(), msg="仓内不得命名为 pi/AGENTS.md，以免被目录扫描误加载")

    def test_init_pi_dry_run_makes_no_writes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            agent_dir = Path(tmp) / "pi-agent"
            plugins_dir = Path(tmp) / "plugins"
            shell_rc = Path(tmp) / ".zshrc"
            env = os.environ.copy()
            env.pop("PI_AGENTS_DIR", None)
            env["PI_AGENT_DIR"] = str(agent_dir)
            env["PI_PLUGINS_DIR"] = str(plugins_dir)
            env["PI_SHELL_RC"] = str(shell_rc)
            env["PI_DOCS_SKILL_DIR"] = str(Path(tmp) / "pi-docs")
            env["PI_PACKAGE_DIR"] = str(Path(tmp) / "missing-pkg")
            env["PI_SKIP_INSTALL"] = "1"

            res = subprocess.run(
                ["bash", str(ROOT / "init-pi.sh"), "--dry-run"],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, msg=f"stdout:\n{res.stdout}\nstderr:\n{res.stderr}")
            self.assertFalse(agent_dir.exists())
            self.assertFalse(plugins_dir.exists())
            self.assertFalse(shell_rc.exists())

    def test_init_pi_retires_openai_proxy_and_injects_cliproxyapi(self) -> None:
        """openai-proxy 已退役：重跑 init-pi.sh 须从本机 settings 剔除其遗留路径（含旧仓库路径），并注入 cliproxyapi 懒加载扩展。"""
        with tempfile.TemporaryDirectory() as tmp:
            agent_dir = Path(tmp) / "pi-agent"
            agent_dir.mkdir(parents=True)
            plugins_dir = Path(tmp) / "plugins"
            shell_rc = Path(tmp) / ".zshrc"
            shell_rc.write_text("# existing zshrc\n", encoding="utf-8")
            settings_path = agent_dir / "settings.json"
            settings_path.write_text(json.dumps({
                "extensions": [
                    "/custom/keep-me/index.mjs",
                    "/old/harness-config/pi/extensions/openai-proxy/openai-proxy.ts",
                    "/custom/plugins/openai-proxy/openai-proxy.ts",
                    "/custom/keep-openai-proxy-helper.ts",
                ],
            }), encoding="utf-8")
            env = os.environ.copy()
            env.pop("PI_AGENTS_DIR", None)
            env["PI_AGENT_DIR"] = str(agent_dir)
            env["PI_PLUGINS_DIR"] = str(plugins_dir)
            env["PI_SHELL_RC"] = str(shell_rc)
            env["PI_DOCS_SKILL_DIR"] = str(Path(tmp) / "pi-docs")
            env["PI_PACKAGE_DIR"] = str(Path(tmp) / "missing-pkg")
            env["PI_SKIP_INSTALL"] = "1"

            res = subprocess.run(
                ["bash", str(ROOT / "init-pi.sh")],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, msg=f"stdout:\n{res.stdout}\nstderr:\n{res.stderr}")

            exts = json.loads(settings_path.read_text(encoding="utf-8"))["extensions"]
            self.assertFalse(
                [e for e in exts if e.endswith("/pi/extensions/openai-proxy/openai-proxy.ts")],
                msg="退役的 openai-proxy 扩展路径未被清理",
            )
            self.assertIn("/custom/plugins/openai-proxy/openai-proxy.ts", exts, msg="仅剔除 /pi/extensions/<retired>/<retired>.ts 后缀，用户自建同名扩展不得被误删")
            self.assertIn("/custom/keep-me/index.mjs", exts)
            self.assertIn("/custom/keep-openai-proxy-helper.ts", exts, msg="仅剔除与 <retired>/<retired>.ts 后缀完全匹配的条目")
            cliproxyapi = str(ROOT / "pi/extensions/cliproxyapi/cliproxyapi.ts")
            self.assertIn(cliproxyapi, exts)
            self.assertLess(exts.index(str(ROOT / "pi/extensions/agent-plugins/agent-plugins.ts")), exts.index(cliproxyapi))
            self.assertLess(exts.index(cliproxyapi), exts.index(str(ROOT / "pi/extensions/ask-user-question/ask-user-question.ts")))
            self.assertFalse((ROOT / "pi/extensions/openai-proxy").exists(), msg="openai-proxy 目录应已从仓内移除")
            self.assertFalse((ROOT / "pi/openai-proxy.example.json").exists())

    def test_init_pi_retires_tool_search_from_default_tools(self) -> None:
        """已退役的 +tool_search 须在重跑 init-pi.sh 时从本机 defaultTools 剔除，同时保留自定义项并保持幂等。"""
        with tempfile.TemporaryDirectory() as tmp:
            agent_dir = Path(tmp) / "pi-agent"
            agent_dir.mkdir(parents=True)
            plugins_dir = Path(tmp) / "plugins"
            shell_rc = Path(tmp) / ".zshrc"
            shell_rc.write_text("# existing zshrc\n", encoding="utf-8")
            settings_path = agent_dir / "settings.json"
            settings_path.write_text(json.dumps({
                "defaultTools": ["+custom_tool", "+tool_search", "+codemode"],
            }), encoding="utf-8")
            env = os.environ.copy()
            env.pop("PI_AGENTS_DIR", None)
            env["PI_AGENT_DIR"] = str(agent_dir)
            env["PI_PLUGINS_DIR"] = str(plugins_dir)
            env["PI_SHELL_RC"] = str(shell_rc)
            env["PI_DOCS_SKILL_DIR"] = str(Path(tmp) / "pi-docs")
            env["PI_PACKAGE_DIR"] = str(Path(tmp) / "missing-pkg")
            env["PI_SKIP_INSTALL"] = "1"

            first = subprocess.run(["bash", str(ROOT / "init-pi.sh")], cwd=ROOT, env=env, text=True, capture_output=True, check=False)
            self.assertEqual(first.returncode, 0, msg=f"stdout:\n{first.stdout}\nstderr:\n{first.stderr}")
            merged = json.loads(settings_path.read_text(encoding="utf-8"))
            self.assertEqual(merged["defaultTools"], ["+custom_tool", "+codemode"])
            self.assertEqual(len(list(agent_dir.glob("settings.json.bak.*"))), 1)

            second = subprocess.run(["bash", str(ROOT / "init-pi.sh")], cwd=ROOT, env=env, text=True, capture_output=True, check=False)
            self.assertEqual(second.returncode, 0, msg=f"stdout:\n{second.stdout}\nstderr:\n{second.stderr}")
            self.assertEqual(json.loads(settings_path.read_text(encoding="utf-8"))["defaultTools"], ["+custom_tool", "+codemode"])
            self.assertEqual(len(list(agent_dir.glob("settings.json.bak.*"))), 1)

    def test_init_pi_upgrades_core_ask_package_filter_for_string_and_dict_entries(self) -> None:
        """已有本机配置中 @arhen/pi-core-ask 无论为裸字符串还是 dict，重跑 init-pi.sh 均须补齐 extensions: [] 过滤以避免重复注册冲突。"""
        for existing_entry, expected_entry in (
            (
                "npm:@arhen/pi-core-ask@1.1.0",
                {"source": "npm:@arhen/pi-core-ask@1.1.0", "extensions": []},
            ),
            (
                {"source": "npm:@arhen/pi-core-ask@1.0.0", "skills": []},
                {"source": "npm:@arhen/pi-core-ask@1.1.0", "skills": [], "extensions": []},
            ),
        ):
            with self.subTest(existing=existing_entry), tempfile.TemporaryDirectory() as tmp:
                agent_dir = Path(tmp) / "pi-agent"
                agent_dir.mkdir(parents=True)
                plugins_dir = Path(tmp) / "plugins"
                shell_rc = Path(tmp) / ".zshrc"
                shell_rc.write_text("# existing zshrc\n", encoding="utf-8")
                settings_path = agent_dir / "settings.json"
                settings_path.write_text(json.dumps({"packages": [existing_entry]}), encoding="utf-8")
                env = os.environ.copy()
                env.pop("PI_AGENTS_DIR", None)
                env["PI_AGENT_DIR"] = str(agent_dir)
                env["PI_PLUGINS_DIR"] = str(plugins_dir)
                env["PI_SHELL_RC"] = str(shell_rc)
                env["PI_DOCS_SKILL_DIR"] = str(Path(tmp) / "pi-docs")
                env["PI_PACKAGE_DIR"] = str(Path(tmp) / "missing-pkg")
                env["PI_SKIP_INSTALL"] = "1"

                res = subprocess.run(["bash", str(ROOT / "init-pi.sh")], cwd=ROOT, env=env, text=True, capture_output=True, check=False)
                self.assertEqual(res.returncode, 0, msg=f"stdout:\n{res.stdout}\nstderr:\n{res.stderr}")
                merged = json.loads(settings_path.read_text(encoding="utf-8"))
                self.assertIn(expected_entry, merged["packages"])

    def test_init_pi_sync_preserves_existing_and_is_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            agent_dir = Path(tmp) / "pi-agent"
            agent_dir.mkdir(parents=True)
            plugins_dir = Path(tmp) / "plugins"
            plugins_dir.mkdir(parents=True)
            # 预置遗留 pi-worker 受管软链，验证 init-pi.sh 会幂等清理
            (plugins_dir / "pi-worker").symlink_to(ROOT / "plugins/pi-worker")
            # 预置旧版复制出的遗留 apply_patch 普通文件，验证 init-pi.sh 会 dry-run 预览并幂等清理
            legacy_bin = agent_dir / "bin/apply_patch"
            legacy_bin.parent.mkdir(parents=True, exist_ok=True)
            legacy_bin.write_text("#!/bin/sh\necho legacy\n", encoding="utf-8")
            legacy_bin.chmod(0o755)
            shell_rc = Path(tmp) / ".zshrc"
            shell_rc.write_text("# existing zshrc\n", encoding="utf-8")

            settings_path = agent_dir / "settings.json"
            existing_settings = {
                "packages": [
                    "../../.r2c/integrations/pi-adapter",
                    "git:github.com/mhbzhy-lost/pi-dcp-migrate@v0.1.3",
                ],
                "extensions": [
                    "/custom/loongsuite-pilot/index.mjs",
                    "/old/harness-config/pi/extensions/tui-lite/tui-lite.ts",
                ],
                "skills": ["/custom/local-skills"],
                "defaultTools": ["+custom_tool"],
                "defaultProvider": "openai",
                "defaultModel": "gpt-5",
                "hideThinkingBlock": False,
                "npmCommand": ["npm", "--registry=https://registry.npmmirror.com"],
            }
            settings_path.write_text(json.dumps(existing_settings), encoding="utf-8")

            env = os.environ.copy()
            env.pop("PI_AGENTS_DIR", None)
            env["PI_AGENT_DIR"] = str(agent_dir)
            env["PI_PLUGINS_DIR"] = str(plugins_dir)
            env["PI_SHELL_RC"] = str(shell_rc)
            env["PI_DOCS_SKILL_DIR"] = str(Path(tmp) / "pi-docs")
            env["PI_PACKAGE_DIR"] = str(Path(tmp) / "missing-pkg")
            env["PI_SKIP_INSTALL"] = "1"

            # 0. --dry-run 仅预览清理，不删除遗留二进制
            dry = self._run_init_pi(env, "--dry-run")
            self.assertEqual(dry.returncode, 0, msg=f"stdout:\n{dry.stdout}\nstderr:\n{dry.stderr}")
            self.assertIn("[dry-run] 清理遗留 Pi 工具 apply_patch：", dry.stdout)
            self.assertNotIn("已清理遗留 Pi 工具 apply_patch", dry.stdout)
            self.assertTrue(legacy_bin.is_file(), msg="--dry-run 不得删除遗留二进制")

            first = subprocess.run(
                ["bash", str(ROOT / "init-pi.sh")],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(first.returncode, 0, msg=f"stdout:\n{first.stdout}\nstderr:\n{first.stderr}")

            # 1. settings.json 深度合并，保留本机配置与非受管扩展，替换旧受管路径，保持渲染器顺序
            merged = json.loads(settings_path.read_text(encoding="utf-8"))
            self.assertEqual(merged["hideThinkingBlock"], True)
            self.assertEqual(merged["npmCommand"], ["npm", "--registry=https://registry.npmjs.org"], msg="模板 npmCommand 须覆盖本机旧的镜像源配置")
            self.assertEqual(merged["cacheWarming"], "streaming")
            self.assertEqual(
                merged["packages"],
                [
                    "../../.r2c/integrations/pi-adapter",
                    "git:github.com/mhbzhy-lost/pi-dcp@v1.1.1",
                    {"source": "npm:@arhen/pi-core-ask@1.1.0", "extensions": []},
                ],
            )
            self.assertEqual(merged["defaultProvider"], "openai")
            self.assertEqual(merged["defaultModel"], "gpt-5")
            self.assertIn("+custom_tool", merged["defaultTools"])
            self.assertIn("+codemode", merged["defaultTools"])

            exts = merged["extensions"]
            self.assertIn("/custom/loongsuite-pilot/index.mjs", exts)
            self.assertNotIn("/old/harness-config/pi/extensions/tui-lite/tui-lite.ts", exts)
            ask_idx = exts.index(str(ROOT / "pi/extensions/ask-user-question/ask-user-question.ts"))
            dcp_idx = exts.index(str(ROOT / "pi/extensions/dcp/dcp.ts"))
            subagents_idx = exts.index(str(ROOT / "pi/extensions/subagents/subagents.ts"))
            compact_idx = exts.index(str(ROOT / "pi/extensions/compact-tools/compact-tools.ts"))
            self.assertLess(ask_idx, compact_idx)
            self.assertLess(dcp_idx, compact_idx)
            self.assertLess(dcp_idx, subagents_idx)
            self.assertLess(subagents_idx, compact_idx)
            self.assertIn(str(ROOT / "pi/extensions/agent-plugins/agent-plugins.ts"), exts)
            self.assertIn(str(ROOT / "pi/extensions/apply-patch/apply-patch.ts"), exts)
            self.assertEqual(len(exts), 1 + 16)
            self.assertIn("/custom/local-skills", merged["skills"])
            self.assertIn(str(ROOT / "skills"), merged["skills"])
            self.assertEqual(stat.S_IMODE(settings_path.stat().st_mode), 0o600)
            self.assertEqual(len(list(agent_dir.glob("settings.json.bak.*"))), 1)

            # 2. keybindings.json 与全局 AGENTS.md 软链
            kb_link = agent_dir / "keybindings.json"
            self.assertTrue(kb_link.is_symlink())
            self.assertEqual(kb_link.resolve(), (ROOT / "pi/keybindings.json").resolve())

            global_md_link = agent_dir / "AGENTS.md"
            self.assertTrue(global_md_link.is_symlink())
            self.assertEqual(global_md_link.resolve(), (ROOT / "pi/GLOBAL.md").resolve())

            # 2.5 apply_patch 已改为纯 TS 扩展：不再复制二进制，仅幂等清理旧版遗留副本
            self.assertIn("已清理遗留 Pi 工具 apply_patch：", first.stdout)
            self.assertFalse(legacy_bin.exists(), msg="遗留 apply_patch 二进制应被清理")

            # 3. 插件软链（排除 pi-worker 且清理遗留受管软链）
            for name in ("code-review", "deepseek-search", "home-connect", "playwright"):
                link = plugins_dir / name
                self.assertTrue(link.is_symlink(), msg=f"缺少插件软链: {link}")
                self.assertEqual(link.resolve(), (ROOT / "plugins" / name).resolve())
            self.assertFalse(
                (plugins_dir / "pi-worker").exists() or (plugins_dir / "pi-worker").is_symlink(),
                msg="pi-worker 不应链接到 Pi，且遗留受管软链须被清理",
            )

            # 4. shell.zsh 注册进 ~/.zshrc
            rc_text = shell_rc.read_text(encoding="utf-8")
            self.assertIn("# >>> harness-config pi >>>", rc_text)
            self.assertIn(str(ROOT / "pi/shell.zsh"), rc_text)
            self.assertIn("# existing zshrc", rc_text)

            # 5. 二次运行完全幂等
            second = subprocess.run(
                ["bash", str(ROOT / "init-pi.sh")],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(second.returncode, 0, msg=f"stdout:\n{second.stdout}\nstderr:\n{second.stderr}")
            self.assertEqual(json.loads(settings_path.read_text(encoding="utf-8")), merged)
            self.assertEqual(len(list(agent_dir.glob("settings.json.bak.*"))), 1)
            self.assertEqual(shell_rc.read_text(encoding="utf-8"), rc_text)
            self.assertNotIn("清理遗留 Pi 工具 apply_patch", second.stdout, msg="二次运行不得重复清理")
            self.assertFalse(legacy_bin.exists())

    def test_init_pi_keeps_user_managed_apply_patch_symlink_and_directory(self) -> None:
        """遗留清理只针对受管普通文件：用户自建的软链 / 目录仅告警并保留。"""
        with tempfile.TemporaryDirectory() as tmp:
            agent_dir = Path(tmp) / "pi-agent"
            target = agent_dir / "bin/apply_patch"
            target.parent.mkdir(parents=True)
            user_script = Path(tmp) / "user-apply_patch"
            user_script.write_text("#!/bin/sh\necho user\n", encoding="utf-8")
            target.symlink_to(user_script)

            env = os.environ.copy()
            env.pop("PI_AGENTS_DIR", None)
            env["PI_AGENT_DIR"] = str(agent_dir)
            env["PI_PLUGINS_DIR"] = str(Path(tmp) / "plugins")
            env["PI_SHELL_RC"] = str(Path(tmp) / ".zshrc")
            env["PI_DOCS_SKILL_DIR"] = str(Path(tmp) / "pi-docs")
            env["PI_PACKAGE_DIR"] = str(Path(tmp) / "missing-pkg")
            env["PI_SKIP_INSTALL"] = "1"

            # 1. 用户软链：保留并告警
            res = self._run_init_pi(env)
            self.assertEqual(res.returncode, 0, msg=f"stdout:\n{res.stdout}\nstderr:\n{res.stderr}")
            self.assertTrue(target.is_symlink(), msg="用户自建软链不得被删除")
            self.assertEqual(target.resolve(), user_script.resolve())
            self.assertIn("不是受管遗留普通文件，跳过清理", res.stderr)
            self.assertNotIn("已清理遗留 Pi 工具 apply_patch", res.stdout)

            # 2. 用户目录：保留并告警（--dry-run 与实际运行均不触碰）
            target.unlink()
            target.mkdir()
            (target / "keep.txt").write_text("keep\n", encoding="utf-8")
            dry = self._run_init_pi(env, "--dry-run")
            self.assertEqual(dry.returncode, 0, msg=f"stdout:\n{dry.stdout}\nstderr:\n{dry.stderr}")
            self.assertIn("不是受管遗留普通文件，跳过清理", dry.stderr)
            self.assertTrue((target / "keep.txt").is_file())
            res2 = self._run_init_pi(env)
            self.assertEqual(res2.returncode, 0, msg=f"stdout:\n{res2.stdout}\nstderr:\n{res2.stderr}")
            self.assertTrue(target.is_dir(), msg="用户自建目录不得被删除")
            self.assertTrue((target / "keep.txt").is_file())
            self.assertIn("不是受管遗留普通文件，跳过清理", res2.stderr)

    def test_init_pi_skips_regular_keybindings_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            agent_dir = Path(tmp) / "pi-agent"
            agent_dir.mkdir(parents=True)
            kb_path = agent_dir / "keybindings.json"
            kb_path.write_text('{"custom": "ctrl+x"}\n', encoding="utf-8")

            env = os.environ.copy()
            env.pop("PI_AGENTS_DIR", None)
            env["PI_AGENT_DIR"] = str(agent_dir)
            env["PI_PLUGINS_DIR"] = str(Path(tmp) / "plugins")
            env["PI_SHELL_RC"] = str(Path(tmp) / ".zshrc")
            env["PI_DOCS_SKILL_DIR"] = str(Path(tmp) / "pi-docs")
            env["PI_PACKAGE_DIR"] = str(Path(tmp) / "missing-pkg")
            env["PI_SKIP_INSTALL"] = "1"

            res = subprocess.run(
                ["bash", str(ROOT / "init-pi.sh")],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0)
            self.assertIn("已存在且不是软链接", res.stderr)
            self.assertFalse(kb_path.is_symlink())
            self.assertEqual(kb_path.read_text(encoding="utf-8"), '{"custom": "ctrl+x"}\n')

    def test_launcher_bypasses_version_and_blocks_duplicate_session_continue(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            fake_pi = tmp_path / "fake-pi"
            fake_pi.write_text("#!/bin/sh\necho \"FAKE_PI:$*\"\n", encoding="utf-8")
            fake_pi.chmod(0o755)

            registry = tmp_path / "registry"
            env = os.environ.copy()
            env["PI_REAL_BIN"] = str(fake_pi)
            env["PI_SESSION_OWNER_REGISTRY"] = str(registry)

            # 1. --version 走 bypass，直接透传，不建 owner 记录
            ver = subprocess.run(
                ["zsh", str(ROOT / "pi/launcher.zsh"), "--version"],
                cwd=tmp_path,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(ver.returncode, 0, msg=f"stderr:\n{ver.stderr}")
            self.assertIn("FAKE_PI:--version", ver.stdout)
            self.assertFalse(registry.exists())

    def test_interactive_packages_manifest_is_pinned_and_isolated_from_settings(self) -> None:
        manifest = ROOT / "pi/interactive-packages.json"
        self.assertTrue(manifest.is_file(), msg=f"缺少 {manifest}")
        data = json.loads(manifest.read_text(encoding="utf-8"))
        self.assertIsInstance(data, dict)
        pkgs = data.get("packages")
        self.assertIsInstance(pkgs, list)
        self.assertIn("npm:pi-subagents@0.90.0", pkgs)
        self.assertEqual(set(data), {"packages"}, msg="清单只应包含 packages 字段")
        exact = re.compile(r"^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*$")
        commit = re.compile(r"^[0-9a-f]{7,40}$")
        for pkg in pkgs:
            self.assertIsInstance(pkg, str)
            self.assertTrue(pkg.startswith(("npm:", "git:")), msg=f"仅支持 npm:/git: 条目: {pkg}")
            name, sep, version = pkg.rpartition("@")
            self.assertTrue(sep and name and version, msg=f"条目必须锁定精确版本/tag/commit: {pkg}")
            self.assertFalse(version.startswith(("^", "~", ">", "<", "=", "*", "x", " ")), msg=f"禁止 semver 范围: {pkg}")
            self.assertNotIn(version, ("latest", "next", "main", "master", "dev"), msg=f"禁止浮动 tag/分支: {pkg}")
            self.assertNotIn(" ", version)
            if pkg.startswith("npm:"):
                self.assertRegex(version, exact, msg=f"npm 条目必须锁定精确版本: {pkg}")
            else:
                self.assertTrue(exact.match(version) or commit.match(version), msg=f"git 条目必须锁定 tag 或 commit: {pkg}")
        self.assertNotIn("pi-subagents", (ROOT / "pi/settings.json").read_text(encoding="utf-8"))

    def _run_launcher_with_argv_capture(self, launcher: Path, argv: list[str]) -> tuple[int, str, dict]:
        """在 pty 下启动 launcher（假 pi 记录 argv），返回 (退出码, stderr, 假 pi 记录)。"""
        tmp_path = launcher.parent
        fake_pi = tmp_path / "fake-pi"
        fake_pi.write_text(
            "#!/usr/bin/env node\n"
            "const { writeFileSync } = require('node:fs');\n"
            "writeFileSync(process.env.FAKE_PI_OUT, JSON.stringify({ argv: process.argv.slice(2), nodeOptions: process.env.NODE_OPTIONS || '' }));\n",
            encoding="utf-8",
        )
        fake_pi.chmod(0o755)
        out_file = tmp_path / "fake-pi-output.json"
        env = os.environ.copy()
        for leaked in ("NODE_OPTIONS", "PI_SUBAGENT_CHILD", "PI_SUBAGENT_FANOUT_CHILD", "PI_SESSION_OWNER_ID", "PI_SESSION_OWNER_REGISTRY", "PI_SESSION_FILE"):
            env.pop(leaked, None)
        env["PI_REAL_BIN"] = str(fake_pi)
        env["PI_SESSION_OWNER_REGISTRY"] = str(tmp_path / "registry")
        env["PI_HEAP_DIAGNOSTIC_DIR"] = str(tmp_path / "heap")
        env["FAKE_PI_OUT"] = str(out_file)
        master_fd, slave_fd = pty.openpty()
        try:
            res = subprocess.run(
                ["zsh", str(launcher), *argv],
                cwd=tmp_path,
                env=env,
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=subprocess.PIPE,
                text=True,
                check=False,
            )
        finally:
            os.close(slave_fd)
            os.close(master_fd)
        info = json.loads(out_file.read_text(encoding="utf-8")) if out_file.is_file() else {}
        return res.returncode, res.stderr, info

    def test_launcher_injects_interactive_packages_only_in_interactive_mode(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            session_owner_arg = str(tmp_path / "extensions/session-owner/session-owner.ts")
            # 假 pi 所在目录即 pi_root：把 launcher 放在临时目录，scripts/ 软链到仓内
            launcher = tmp_path / "launcher.zsh"
            launcher.write_text((ROOT / "pi/launcher.zsh").read_text(encoding="utf-8"), encoding="utf-8")
            (tmp_path / "scripts").symlink_to(ROOT / "pi/scripts")
            (tmp_path / "extensions").symlink_to(ROOT / "pi/extensions")
            (tmp_path / "interactive-packages.json").write_text((ROOT / "pi/interactive-packages.json").read_text(encoding="utf-8"), encoding="utf-8")

            # 1. 交互模式（无参数，pty）：session-owner 与锁版包一同以 -e 传入，且置于用户参数之前
            code, stderr, info = self._run_launcher_with_argv_capture(launcher, [])
            self.assertEqual(code, 0, msg=f"stderr:\n{stderr}")
            argv = info.get("argv") or []
            self.assertIn(session_owner_arg, argv, msg=f"stderr:\n{stderr}\nargv: {argv}")
            self.assertEqual(argv.count("-e"), 2, msg=f"应恰好注入两个 -e: {argv}")
            self.assertEqual(argv[0], "-e")
            self.assertEqual(argv[2], "-e")
            self.assertEqual(argv[3], "npm:pi-subagents@0.90.0")
            self.assertEqual(argv[-2:], ["-e", "npm:pi-subagents@0.90.0"])
            self.assertEqual(info.get("nodeOptions"), "")

            shutil.rmtree(tmp_path / "registry")
            # 2. 非交互 bypass（--version）：不加载 pi-subagents，参数原样透传
            code, stderr, info = self._run_launcher_with_argv_capture(launcher, ["--version"])
            self.assertEqual(code, 0, msg=f"stderr:\n{stderr}")
            argv = info.get("argv") or []
            self.assertEqual(argv, ["--version"])
            self.assertFalse((tmp_path / "registry").exists())

            # 3. 含空格的包名经 NUL 分隔读入后仍是单个参数
            (tmp_path / "interactive-packages.json").write_text(
                json.dumps({"packages": ["npm:a b@1.0.0", "npm:c@2.0.0"]}), encoding="utf-8"
            )
            code, stderr, info = self._run_launcher_with_argv_capture(launcher, [])
            self.assertEqual(code, 0, msg=f"stderr:\n{stderr}")
            argv = info.get("argv") or []
            self.assertEqual(argv[-4:], ["-e", "npm:a b@1.0.0", "-e", "npm:c@2.0.0"])

            # 4. 清单缺失时静默跳过，只注入 session-owner
            (tmp_path / "interactive-packages.json").unlink()
            code, stderr, info = self._run_launcher_with_argv_capture(launcher, [])
            self.assertEqual(code, 0, msg=f"stderr:\n{stderr}")
            self.assertEqual(info.get("argv"), ["-e", session_owner_arg])

            # 5. 清单非法 JSON / packages 非字符串数组：中文报错且非零退出，不拉起 pi
            for bad in ("{bad", '{"packages": "npm:x@1.0.0"}', '{"packages": [1]}', '{"packages": [""]} ', '{"other": []}'):
                (tmp_path / "interactive-packages.json").write_text(bad, encoding="utf-8")
                out_file = tmp_path / "fake-pi-output.json"
                out_file.unlink(missing_ok=True)
                code, stderr, info = self._run_launcher_with_argv_capture(launcher, [])
                self.assertNotEqual(code, 0, msg=f"清单 {bad!r} 应失败")
                self.assertIn("错误:", stderr)
                self.assertIn("interactive-packages.json", stderr)
                self.assertNotIn("parameter not set", stderr)
                self.assertFalse(out_file.exists(), msg=f"清单 {bad!r} 非法时不得拉起 pi")

            # 6. bypass 模式忽略非法清单（非交互不读取清单）
            (tmp_path / "interactive-packages.json").write_text("{bad", encoding="utf-8")
            code, stderr, info = self._run_launcher_with_argv_capture(launcher, ["--version"])
            self.assertEqual(code, 0, msg=f"stderr:\n{stderr}")
            self.assertEqual(info.get("argv"), ["--version"])

    def test_launcher_node_script_receives_heap_flags_with_spaces_without_leaking_node_options(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            diag_dir = tmp_path / "diag with spaces" / "heap"
            out_file = tmp_path / "fake-pi-output.json"
            fake_pi = tmp_path / "fake-pi"
            fake_pi.write_text(
                "#!/usr/bin/env node\n"
                "const { spawnSync } = require('node:child_process');\n"
                "const { writeFileSync } = require('node:fs');\n"
                "const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(process.env.NODE_OPTIONS || \"\")'], { encoding: 'utf8' });\n"
                "writeFileSync(process.env.FAKE_PI_OUT, JSON.stringify({\n"
                "  execArgv: process.execArgv,\n"
                "  argv: process.argv.slice(2),\n"
                "  childNodeOptions: child.stdout,\n"
                "  ownNodeOptions: process.env.NODE_OPTIONS || '',\n"
                "}));\n",
                encoding="utf-8",
            )
            fake_pi.chmod(0o755)

            registry = tmp_path / "registry"
            env = os.environ.copy()
            env.pop("NODE_OPTIONS", None)
            env["PI_REAL_BIN"] = str(fake_pi)
            env["PI_SESSION_OWNER_REGISTRY"] = str(registry)
            env["PI_HEAP_DIAGNOSTIC_DIR"] = str(diag_dir)
            env["FAKE_PI_OUT"] = str(out_file)

            master_fd, slave_fd = pty.openpty()
            try:
                res = subprocess.run(
                    ["zsh", str(ROOT / "pi/launcher.zsh")],
                    cwd=tmp_path,
                    env=env,
                    stdin=slave_fd,
                    stdout=slave_fd,
                    stderr=subprocess.PIPE,
                    text=True,
                    check=False,
                )
            finally:
                os.close(slave_fd)
                os.close(master_fd)

            self.assertEqual(res.returncode, 0, msg=f"stderr:\n{res.stderr}")
            self.assertTrue(out_file.is_file(), msg=f"fake-pi 未输出文件; stderr:\n{res.stderr}")
            info = json.loads(out_file.read_text(encoding="utf-8"))
            self.assertIn("--max-old-space-size=8192", info["execArgv"])
            self.assertIn("--heapsnapshot-near-heap-limit=2", info["execArgv"])
            self.assertIn(f"--diagnostic-dir={diag_dir}", info["execArgv"])
            self.assertEqual(info["ownNodeOptions"], "")
            self.assertEqual(info["childNodeOptions"], "")

    def test_launcher_node_script_bypass_version_succeeds_under_no_unset(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            fake_pi = tmp_path / "fake-pi"
            fake_pi.write_text(
                "#!/usr/bin/env node\n"
                "console.log('FAKE_NODE_PI:' + process.argv.slice(2).join(' '));\n",
                encoding="utf-8",
            )
            fake_pi.chmod(0o755)

            registry = tmp_path / "registry"
            env = os.environ.copy()
            env.pop("NODE_OPTIONS", None)
            env["PI_REAL_BIN"] = str(fake_pi)
            env["PI_SESSION_OWNER_REGISTRY"] = str(registry)

            res = subprocess.run(
                ["zsh", str(ROOT / "pi/launcher.zsh"), "--version"],
                cwd=tmp_path,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, msg=f"stderr:\n{res.stderr}")
            self.assertNotIn("parameter not set", res.stderr)
            self.assertIn("FAKE_NODE_PI:--version", res.stdout)
            self.assertFalse(registry.exists())

    def test_pi_docs_skill_exists_and_init_links_local_package_docs(self) -> None:
        skill_md = ROOT / ".agents/skills/pi-docs/SKILL.md"
        self.assertTrue(skill_md.is_file())
        text = skill_md.read_text(encoding="utf-8")
        self.assertIn("name: pi-docs", text)
        self.assertIn("docs/extensions.md", text)
        self.assertIn("docs/models-configuration.md", text)

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            fake_pkg = tmp_path / "pkg"
            (fake_pkg / "docs").mkdir(parents=True)
            (fake_pkg / "examples").mkdir()
            (fake_pkg / "schemas").mkdir()
            (fake_pkg / "README.md").write_text("# Pi\n", encoding="utf-8")
            (fake_pkg / "package.json").write_text(
                json.dumps({"name": "@earendil-works/pi-coding-agent", "version": "1.6.0"}),
                encoding="utf-8",
            )

            docs_target = tmp_path / "pi-docs"
            env = os.environ.copy()
            env.pop("PI_AGENTS_DIR", None)
            env["PI_AGENT_DIR"] = str(tmp_path / "agent")
            env["PI_PLUGINS_DIR"] = str(tmp_path / "plugins")
            env["PI_SHELL_RC"] = str(tmp_path / ".zshrc")
            env["PI_PACKAGE_DIR"] = str(fake_pkg)
            env["PI_DOCS_SKILL_DIR"] = str(docs_target)
            env["PI_SKIP_INSTALL"] = "1"  # 假包版本 1.6.0 与锁版不同，离线测试须跳过版本对齐

            # 1. --dry-run 不落盘
            dry = subprocess.run(
                ["bash", str(ROOT / "init-pi.sh"), "--dry-run"],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(dry.returncode, 0, msg=dry.stderr)
            self.assertFalse(docs_target.exists())

            # 2. 真实运行创建 4 个软链
            first = subprocess.run(
                ["bash", str(ROOT / "init-pi.sh")],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(first.returncode, 0, msg=first.stderr)
            for asset in ("docs", "examples", "schemas", "README.md"):
                link = docs_target / asset
                self.assertTrue(link.is_symlink(), msg=f"缺少软链: {link}")
                self.assertEqual(link.resolve(), (fake_pkg / asset).resolve())

            # 3. 二次运行幂等
            second = subprocess.run(
                ["bash", str(ROOT / "init-pi.sh")],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(second.returncode, 0, msg=second.stderr)
            self.assertIn("Pi 文档 docs：链接已正确", second.stdout)

            # 4. 已有真实文件/目录不覆盖，仅告警跳过
            (docs_target / "README.md").unlink()
            (docs_target / "README.md").write_text("local custom\n", encoding="utf-8")
            third = subprocess.run(
                ["bash", str(ROOT / "init-pi.sh")],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(third.returncode, 0, msg=third.stderr)
            self.assertIn("已存在且不是软链接", third.stderr)
            self.assertEqual((docs_target / "README.md").read_text(encoding="utf-8"), "local custom\n")

    def test_init_pi_handles_missing_pi_package_gracefully(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            docs_target = tmp_path / "pi-docs"
            env = os.environ.copy()
            env.pop("PI_AGENTS_DIR", None)
            env["PI_AGENT_DIR"] = str(tmp_path / "agent")
            env["PI_PLUGINS_DIR"] = str(tmp_path / "plugins")
            env["PI_SHELL_RC"] = str(tmp_path / ".zshrc")
            env["PI_PACKAGE_DIR"] = str(tmp_path / "does-not-exist")
            env["PI_DOCS_SKILL_DIR"] = str(docs_target)
            env["PI_SKIP_INSTALL"] = "1"

            res = subprocess.run(
                ["bash", str(ROOT / "init-pi.sh")],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, msg=res.stderr)
            self.assertIn("未找到本机 @earendil-works/pi-coding-agent 包", res.stdout)
            self.assertFalse(docs_target.exists())


    # ---------- harness-evaluator 只读角色与 harness-eval 结构隔离 ----------

    def test_pi_harness_evaluator_agent_and_structural_isolation(self) -> None:
        agent_path = ROOT / "pi/agents/harness-evaluator.md"
        self.assertTrue(agent_path.is_file(), msg=f"缺少 Pi 只读评测角色: {agent_path}")
        frontmatter, body = split_agent_frontmatter(agent_path)
        self.assertIn("\nname: harness-evaluator\n", frontmatter)
        self.assertIn("\nmodel: inherit\n", frontmatter)
        self.assertIn("\ninheritSkills: false\n", frontmatter)
        self.assertIn("\ndefaultContext: fresh\n", frontmatter)
        self.assertIn("\nacceptanceRole: read-only\n", frontmatter)
        self.assertLessEqual(len(frontmatter_scalar(frontmatter, "description")), 300, msg="description 须 ≤ 300 字符")

        tools = frontmatter_list(frontmatter, "tools")
        exclude_tools = frontmatter_list(frontmatter, "excludeTools")
        self.assertEqual(tools, ["read", "grep", "find", "ls", "bash"])
        self.assertTrue({"write", "edit", "apply_patch"} <= set(exclude_tools), msg=f"excludeTools 须含 write/edit/apply_patch: {exclude_tools}")
        for forbidden in ("write", "edit", "apply_patch", "applypatch"):
            self.assertNotIn(forbidden, tools, msg=f"tools 不得含写入工具: {forbidden}")

        # 正文遵循 Spec §5：先经 shell 解析并校验 EVAL_ROOT，再以绝对路径按需读规程、跑脚本，且只输出 4 节报告
        assert_harness_evaluator_body(self, body)

        # 结构隔离：harness-eval/ 不是技能目录，规程无 frontmatter，全局技能目录无指向它的条目或软链
        eval_root = ROOT / "harness-eval"
        self.assertTrue((eval_root / "scripts").is_dir(), msg="harness-eval/scripts 应已由 Task 1 落地")
        self.assertTrue((eval_root / "README.md").is_file(), msg="缺少 harness-eval/README.md")
        for path in eval_root.rglob("*"):
            self.assertNotEqual(path.name, "SKILL.md", msg=f"harness-eval/ 严禁出现 SKILL.md: {path}")
            self.assertNotEqual(path.name, "skills", msg=f"harness-eval/ 严禁出现 skills/ 子目录: {path}")
        for forbidden in ("package.json", "node_modules"):
            self.assertFalse((eval_root / forbidden).exists(), msg=f"harness-eval/ 不得含 {forbidden}")
        guides_dir = eval_root / "guides"
        guides = sorted(guides_dir.glob("*.md")) if guides_dir.is_dir() else []
        for guide in guides:
            self.assertFalse(
                guide.read_text(encoding="utf-8").startswith("---"),
                msg=f"规程不得带 YAML frontmatter（避免被识别为技能）: {guide}",
            )
        self.assertNotIn("harness-eval", (ROOT / "pi/settings.json").read_text(encoding="utf-8"))
        for skills_root in GLOBAL_SKILLS_ROOTS:
            self.assertFalse((skills_root / "harness-eval").exists() or (skills_root / "harness-eval").is_symlink(), msg=f"全局技能目录不得注册 harness-eval: {skills_root}")
            self.assertEqual(symlinks_into(skills_root, "harness-eval"), [], msg=f"{skills_root} 下不得有指向 harness-eval 的软链")

    def test_init_pi_syncs_agents_idempotently_and_respects_real_files(self) -> None:
        """pi/agents/*.md 逐文件软链：dry-run 零写入、首链、错链重指、真实文件跳过、二次幂等，且不触碰 pi/settings.json。"""
        source = ROOT / "pi/agents/harness-evaluator.md"
        template = ROOT / "pi/settings.json"
        template_before = template.read_bytes()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            agent_dir = tmp_path / "pi-agent"
            agent_dir.mkdir(parents=True)
            agents_dir = agent_dir / "agents"
            settings_path = agent_dir / "settings.json"
            settings_path.write_text(json.dumps({"extensions": ["/custom/keep-me/index.mjs"]}), encoding="utf-8")
            env = os.environ.copy()
            env.pop("PI_AGENTS_DIR", None)
            env["PI_AGENT_DIR"] = str(agent_dir)
            env["PI_PLUGINS_DIR"] = str(tmp_path / "plugins")
            env["PI_SHELL_RC"] = str(tmp_path / ".zshrc")
            env["PI_DOCS_SKILL_DIR"] = str(tmp_path / "pi-docs")
            env["PI_PACKAGE_DIR"] = str(tmp_path / "missing-pkg")
            env["PI_SKIP_INSTALL"] = "1"

            # usage() 与头部注释须登记 PI_AGENTS_DIR 覆盖项
            usage = subprocess.run(["bash", str(ROOT / "init-pi.sh"), "--help"], cwd=ROOT, env=env, text=True, capture_output=True, check=False)
            self.assertEqual(usage.returncode, 0, msg=usage.stderr)
            self.assertIn("PI_AGENTS_DIR", usage.stdout)
            script_text = (ROOT / "init-pi.sh").read_text(encoding="utf-8")
            self.assertNotIn("shopt -s nullglob", script_text, msg="不得用 shopt -s nullglob 改变全局 shell 状态")

            # 0. --dry-run 零写入：预览但不创建 $AGENT_DIR/agents
            dry = self._run_init_pi(env, "--dry-run")
            self.assertEqual(dry.returncode, 0, msg=f"stdout:\n{dry.stdout}\nstderr:\n{dry.stderr}")
            self.assertIn(f"[dry-run] Pi agent harness-evaluator.md：新建链接 → {source}", dry.stdout)
            self.assertFalse(agents_dir.exists(), msg="--dry-run 不得创建 $AGENT_DIR/agents")

            # 1. 首次同步创建软链
            first = self._run_init_pi(env)
            self.assertEqual(first.returncode, 0, msg=f"stdout:\n{first.stdout}\nstderr:\n{first.stderr}")
            link = agents_dir / "harness-evaluator.md"
            self.assertTrue(link.is_symlink(), msg=f"缺少 Pi agent 软链: {link}")
            self.assertEqual(os.readlink(link), str(source))
            self.assertEqual(link.resolve(), source.resolve())
            self.assertIn(f"Pi agent harness-evaluator.md：已链接 → {source}", first.stdout)

            # 2. 二次运行幂等
            second = self._run_init_pi(env)
            self.assertEqual(second.returncode, 0, msg=f"stdout:\n{second.stdout}\nstderr:\n{second.stderr}")
            self.assertIn("Pi agent harness-evaluator.md：链接已正确", second.stdout)
            self.assertEqual(os.readlink(link), str(source))

            # 3. 错链自动重指
            link.unlink()
            link.symlink_to(tmp_path / "wrong-target.md")
            third = self._run_init_pi(env)
            self.assertEqual(third.returncode, 0, msg=f"stdout:\n{third.stdout}\nstderr:\n{third.stderr}")
            self.assertIn(f"Pi agent harness-evaluator.md：链接已重指 → {source}", third.stdout)
            self.assertEqual(os.readlink(link), str(source))

            # 4. 同名真实文件告警跳过，不覆盖
            link.unlink()
            link.write_text("# local custom\n", encoding="utf-8")
            fourth = self._run_init_pi(env)
            self.assertEqual(fourth.returncode, 0, msg=f"stdout:\n{fourth.stdout}\nstderr:\n{fourth.stderr}")
            self.assertIn(f"警告: {link} 已存在且不是软链接", fourth.stderr)
            self.assertFalse(link.is_symlink())
            self.assertEqual(link.read_text(encoding="utf-8"), "# local custom\n")

            # 5. PI_AGENTS_DIR 可覆盖落点，默认目录不再新建软链
            custom_agents = tmp_path / "custom-agents"
            env["PI_AGENTS_DIR"] = str(custom_agents)
            fifth = self._run_init_pi(env)
            self.assertEqual(fifth.returncode, 0, msg=f"stdout:\n{fifth.stdout}\nstderr:\n{fifth.stderr}")
            custom_link = custom_agents / "harness-evaluator.md"
            self.assertTrue(custom_link.is_symlink(), msg=f"PI_AGENTS_DIR 覆盖未生效: {custom_link}")
            self.assertEqual(os.readlink(custom_link), str(source))
            self.assertEqual(link.read_text(encoding="utf-8"), "# local custom\n", msg="切换 PI_AGENTS_DIR 后不得再改动默认目录")

            # 6. 不碰 pi/settings.json 模板；全局 skills 严格只含仓内 skills/，绝不含 harness-eval
            self.assertEqual(template.read_bytes(), template_before, msg="角色同步不得改动 pi/settings.json")
            merged = json.loads(settings_path.read_text(encoding="utf-8"))
            self.assertEqual(merged["skills"], [str(ROOT / "skills")])
            self.assertEqual(len(merged["extensions"]), 1 + 16, msg="受管扩展数不变（1 个自定义 + 16 个受管）")
            self.assertEqual(symlinks_into(agent_dir, "harness-eval"), [], msg="~/.pi/agent 下不得有指向 harness-eval 的软链")

    # ---------- Pi 主版本锁定（pi/version.json + init-pi.sh 版本对齐，全部离线） ----------

    @staticmethod
    def _write_fake_pi_pkg(pkg_dir: Path, version: str) -> None:
        for sub in ("docs", "examples", "schemas"):
            (pkg_dir / sub).mkdir(parents=True, exist_ok=True)
        (pkg_dir / "README.md").write_text("# Pi\n", encoding="utf-8")
        (pkg_dir / "package.json").write_text(
            json.dumps({"name": "@earendil-works/pi-coding-agent", "version": version}),
            encoding="utf-8",
        )

    def _lock_fixture(self, tmp_path: Path, installed_version: str | None):
        """构造完全离线的锁版测试环境：假包目录 + 假 npm（PATH 隔离，记录每次调用参数）。"""
        fake_pkg = tmp_path / "pkg"
        if installed_version is not None:
            self._write_fake_pi_pkg(fake_pkg, installed_version)
        bin_dir = tmp_path / "bin"
        bin_dir.mkdir()
        npm_log = tmp_path / "npm-calls.jsonl"
        fake_npm = bin_dir / "npm"
        fake_npm.write_text(
            "#!/usr/bin/env python3\n"
            "import json, os, sys\n"
            "args = sys.argv[1:]\n"
            "with open(os.environ['FAKE_NPM_LOG'], 'a', encoding='utf-8') as f:\n"
            "    f.write(json.dumps(args) + '\\n')\n"
            "if args[:2] == ['root', '-g']:\n"
            "    print(os.environ['FAKE_NPM_GLOBAL_ROOT']); sys.exit(0)\n"
            "if os.environ.get('FAKE_NPM_FAIL') == '1':\n"
            "    sys.stderr.write('fake npm: simulated install failure\\n'); sys.exit(7)\n"
            "name, _, version = args[2].rpartition('@')\n"
            "pkg_dir = os.environ['FAKE_NPM_PKG_DIR']\n"
            "for sub in ('docs', 'examples', 'schemas'):\n"
            "    os.makedirs(os.path.join(pkg_dir, sub), exist_ok=True)\n"
            "with open(os.path.join(pkg_dir, 'README.md'), 'w') as f:\n"
            "    f.write('# Pi\\n')\n"
            "with open(os.path.join(pkg_dir, 'package.json'), 'w') as f:\n"
            "    json.dump({'name': name, 'version': version}, f)\n",
            encoding="utf-8",
        )
        fake_npm.chmod(0o755)
        env = os.environ.copy()
        env.pop("PI_AGENTS_DIR", None)
        env.pop("PI_NPM_REGISTRY", None)
        env.pop("PI_SKIP_INSTALL", None)
        env["PATH"] = f"{bin_dir}:{env['PATH']}"
        env["PI_AGENT_DIR"] = str(tmp_path / "agent")
        env["PI_PLUGINS_DIR"] = str(tmp_path / "plugins")
        env["PI_SHELL_RC"] = str(tmp_path / ".zshrc")
        env["PI_PACKAGE_DIR"] = str(fake_pkg)
        env["PI_DOCS_SKILL_DIR"] = str(tmp_path / "pi-docs")
        env["FAKE_NPM_LOG"] = str(npm_log)
        env["FAKE_NPM_GLOBAL_ROOT"] = str(tmp_path / "global-root")
        env["FAKE_NPM_PKG_DIR"] = str(fake_pkg)
        return env, fake_pkg, npm_log

    @staticmethod
    def _npm_calls(npm_log: Path) -> list:
        if not npm_log.is_file():
            return []
        return [json.loads(line) for line in npm_log.read_text(encoding="utf-8").splitlines() if line.strip()]

    def _run_init_pi(self, env: dict, *args: str):
        return subprocess.run(
            ["bash", str(ROOT / "init-pi.sh"), *args],
            cwd=ROOT,
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )

    def test_pi_version_lock_file_pins_exact_version(self) -> None:
        lock_path = ROOT / "pi/version.json"
        self.assertTrue(lock_path.is_file(), msg=f"缺少版本锁定文件: {lock_path}")
        data = json.loads(lock_path.read_text(encoding="utf-8"))
        self.assertEqual(set(data), {"package", "version"}, msg="锁定文件只应包含 package 与 version 两键")
        self.assertEqual(data["package"], "@earendil-works/pi-coding-agent")
        self.assertEqual(data["version"], "1.10.0")
        self.assertRegex(data["version"], r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*$")
        self.assertFalse(data["version"].startswith(("^", "~", ">", "<", "=", "*")))
        self.assertNotIn(data["version"], ("latest", "next", "dev"))

    def test_init_pi_locked_version_never_calls_npm(self) -> None:
        """已是锁定版本时，不传 --skip-install 也不调用 npm（幂等、零联网）。"""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            env, fake_pkg, npm_log = self._lock_fixture(tmp_path, "1.10.0")
            env["FAKE_NPM_FAIL"] = "1"  # 任何意外的 npm 调用都会失败，双保险
            res = self._run_init_pi(env)
            self.assertEqual(res.returncode, 0, msg=f"stdout:\n{res.stdout}\nstderr:\n{res.stderr}")
            self.assertIn("已锁定为 @earendil-works/pi-coding-agent@1.10.0", res.stdout)
            self.assertEqual(self._npm_calls(npm_log), [], msg="已锁定时不得调用 npm")

    def test_init_pi_version_mismatch_or_missing_dry_run_and_skip(self) -> None:
        """版本不一致或缺失时：--dry-run 零写入零联网；--skip-install / PI_SKIP_INSTALL=1 均跳过 npm。"""
        for installed in ("1.6.1", None):
            with tempfile.TemporaryDirectory() as tmp:
                tmp_path = Path(tmp).resolve()
                env, fake_pkg, npm_log = self._lock_fixture(tmp_path, installed)
                expected_cmd = "npm install -g @earendil-works/pi-coding-agent@1.10.0 --no-audit --no-fund --registry https://registry.npmjs.org"

                dry = self._run_init_pi(env, "--dry-run")
                self.assertEqual(dry.returncode, 0, msg=dry.stderr)
                self.assertIn("[dry-run] Pi 本体", dry.stdout)
                self.assertIn(expected_cmd, dry.stdout)
                self.assertIn("未安装" if installed is None else "1.6.1", dry.stdout)
                self.assertEqual(self._npm_calls(npm_log), [], msg="dry-run 不得调用 npm")
                self.assertFalse((tmp_path / "agent").exists())
                self.assertFalse((tmp_path / "pi-docs").exists())

                skip_flag = self._run_init_pi(env, "--skip-install")
                self.assertEqual(skip_flag.returncode, 0, msg=skip_flag.stderr)
                self.assertIn("已跳过版本对齐（--skip-install / PI_SKIP_INSTALL=1）", skip_flag.stdout)
                self.assertEqual(self._npm_calls(npm_log), [], msg="--skip-install 不得调用 npm")

                env["PI_SKIP_INSTALL"] = "1"
                skip_env = self._run_init_pi(env)
                self.assertEqual(skip_env.returncode, 0, msg=skip_env.stderr)
                self.assertIn("已跳过版本对齐（--skip-install / PI_SKIP_INSTALL=1）", skip_env.stdout)
                self.assertEqual(self._npm_calls(npm_log), [], msg="PI_SKIP_INSTALL=1 不得调用 npm")
                if installed is not None:
                    self.assertEqual(
                        json.loads((fake_pkg / "package.json").read_text(encoding="utf-8"))["version"],
                        "1.6.1",
                        msg="跳过安装时不得改动已装包",
                    )
                else:
                    self.assertFalse(fake_pkg.exists())

    def test_init_pi_installs_locked_version_with_fake_npm(self) -> None:
        """真实执行路径（假 npm）：参数精确、registry 覆盖生效、安装后对齐并建好 pi-docs 软链。"""
        for installed in ("1.6.1", None):
            for registry in (None, "https://registry.example.test"):
                with tempfile.TemporaryDirectory() as tmp:
                    tmp_path = Path(tmp).resolve()
                    env, fake_pkg, npm_log = self._lock_fixture(tmp_path, installed)
                    if registry:
                        env["PI_NPM_REGISTRY"] = registry
                    res = self._run_init_pi(env)
                    self.assertEqual(res.returncode, 0, msg=f"stdout:\n{res.stdout}\nstderr:\n{res.stderr}")
                    expected = ["install", "-g", "@earendil-works/pi-coding-agent@1.10.0", "--no-audit", "--no-fund"]
                    expected = ["install", "-g", "@earendil-works/pi-coding-agent@1.10.0", "--no-audit", "--no-fund", "--registry", "https://registry.npmjs.org"]
                    if registry:
                        expected[-1] = registry
                    self.assertEqual(self._npm_calls(npm_log), [expected], msg="npm 参数必须精确匹配锁版安装命令")
                    self.assertEqual(
                        json.loads((fake_pkg / "package.json").read_text(encoding="utf-8"))["version"],
                        "1.10.0",
                    )
                    self.assertIn("已对齐到 @earendil-works/pi-coding-agent@1.10.0", res.stdout)
                    for asset in ("docs", "examples", "schemas", "README.md"):
                        link = tmp_path / "pi-docs" / asset
                        self.assertTrue(link.is_symlink(), msg=f"安装后缺少 pi-docs 软链: {link}")
                        self.assertEqual(link.resolve(), (fake_pkg / asset).resolve())

    def test_init_pi_install_failure_exits_nonzero_with_hint(self) -> None:
        """npm 安装失败时非零退出，stderr 含 PI_NPM_REGISTRY 与 --skip-install 提示。"""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            env, fake_pkg, npm_log = self._lock_fixture(tmp_path, "1.6.1")
            env["FAKE_NPM_FAIL"] = "1"
            res = self._run_init_pi(env)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("PI_NPM_REGISTRY", res.stderr)
            self.assertIn("--skip-install", res.stderr)
            self.assertEqual(
                json.loads((fake_pkg / "package.json").read_text(encoding="utf-8"))["version"],
                "1.6.1",
                msg="安装失败时不得改动已装包",
            )

    def test_init_pi_rejects_ali_and_mirror_registries(self) -> None:
        """Pi 依赖严格走官方 npm 源：传入阿里/镜像源时在任何写入与 npm 调用之前立即拒绝（含 --dry-run 与已锁定 1.10.0 场景）。"""
        for registry in (
            "https://registry.anpm.alibaba-inc.com",
            "https://registry.npmmirror.com/",
            "https://registry.npm.taobao.org",
            "https://npm.aliyun.com",
        ):
            for installed in ("1.10.0", "1.6.1"):
                for args in ((), ("--dry-run",)):
                    with self.subTest(registry=registry, installed=installed, args=args):
                        with tempfile.TemporaryDirectory() as tmp:
                            tmp_path = Path(tmp).resolve()
                            env, fake_pkg, npm_log = self._lock_fixture(tmp_path, installed)
                            env["PI_NPM_REGISTRY"] = registry
                            res = self._run_init_pi(env, *args)
                            self.assertNotEqual(res.returncode, 0, msg=f"stdout:\n{res.stdout}\nstderr:\n{res.stderr}")
                            self.assertIn("禁止", res.stderr)
                            self.assertIn(registry, res.stderr)
                            self.assertEqual(self._npm_calls(npm_log), [], msg="非法 registry 必须在调用 npm 之前被拒绝")
                            self.assertFalse((tmp_path / "agent").exists(), msg="非法 registry 必须在任何同步写入之前被拒绝")

    def test_tracked_lockfiles_and_pi_configs_forbid_ali_registries(self) -> None:
        """入库 lockfile 与 Pi 配置严禁混入阿里/镜像源；pi-worker UI 子工程以 .npmrc 显式锁定官方源。"""
        npmrc = ROOT / "plugins/pi-worker/ui-src/.npmrc"
        self.assertTrue(npmrc.is_file(), msg=f"缺少 pi-worker UI 子工程的 npm 源锁定文件: {npmrc}")
        self.assertIn("https://registry.npmjs.org", npmrc.read_text(encoding="utf-8"))
        git = shutil.which("git1") or "git"
        tracked_locks = subprocess.run(
            [git, "ls-files", "--", "*package-lock.json"],
            cwd=ROOT,
            text=True,
            capture_output=True,
            check=True,
        ).stdout.split()
        self.assertIn("plugins/pi-worker/ui-src/package-lock.json", tracked_locks, msg="git ls-files 未列出预期的入库 lockfile")
        forbidden = ("alibaba-inc.com", "npmmirror.com", "npm.taobao.org", "aliyun.com")
        for rel in ("README.md", "pi/settings.json", "pi/interactive-packages.json", *tracked_locks):
            text = (ROOT / rel).read_text(encoding="utf-8")
            for marker in forbidden:
                self.assertNotIn(marker, text, msg=f"{rel} 严禁出现阿里/镜像源: {marker}")


if __name__ == "__main__":
    unittest.main()
