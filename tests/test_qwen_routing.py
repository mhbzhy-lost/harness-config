import json
import os
import socket
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]

EVALUATOR_REPORT_SECTIONS = (
    "执行与数据可用性",
    "确定性指标",
    "归因与整改建议",
    "边界与未决",
)


def parse_tools(frontmatter: str) -> list[str]:
    tools: list[str] = []
    in_tools = False
    for line in frontmatter.splitlines():
        if line == "tools:":
            in_tools = True
            continue
        if in_tools and line.startswith("  - "):
            tools.append(line[4:].strip())
        elif in_tools and line and not line.startswith(" "):
            in_tools = False
    return tools


def frontmatter_scalar(frontmatter: str, key: str) -> str:
    for line in frontmatter.splitlines():
        if line.startswith(f"{key}:"):
            return line[len(key) + 1:].strip()
    raise AssertionError(f"frontmatter 缺少 {key}")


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


def read_agent(path: Path) -> tuple[str, str]:
    text = path.read_text(encoding="utf-8")
    if not text.startswith("---\n"):
        raise AssertionError(f"{path} has no YAML frontmatter")
    parts = text.split("---", 2)
    if len(parts) != 3:
        raise AssertionError(f"{path} has malformed frontmatter")
    return parts[1], parts[2]


class QwenRoutingConfigTest(unittest.TestCase):
    def test_explore_uses_abstract_fast_grade(self) -> None:
        settings = json.loads((ROOT / "qwen/settings.json").read_text(encoding="utf-8"))
        self.assertEqual(settings["agents"]["builtin"]["exploreModel"], "fast")
        self.assertNotIn("fastModel", settings)
        self.assertNotIn("modelGrades", settings["agents"])

    def test_python_bytecode_is_ignored(self) -> None:
        ignore_rules = (ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()
        self.assertIn("__pycache__/", ignore_rules)

    def test_review_agent_keeps_native_review_model_override(self) -> None:
        frontmatter, _ = read_agent(ROOT / "qwen/agents/review-agent.md")
        self.assertIn("\nmodel: qwen4-max\n", frontmatter)

    def test_test_runner_has_no_file_write_tools(self) -> None:
        frontmatter, _body = read_agent(ROOT / "qwen/agents/test-runner.md")
        self.assertIn("\nname: test-runner\n", frontmatter)
        self.assertIn("\nmodel: fast\n", frontmatter)

        tools = []
        in_tools = False
        for line in frontmatter.splitlines():
            if line == "tools:":
                in_tools = True
                continue
            if in_tools and line.startswith("  - "):
                tools.append(line[4:].strip())
            elif in_tools and line and not line.startswith(" "):
                in_tools = False

        self.assertEqual(
            set(tools),
            {"read_file", "grep_search", "glob", "run_shell_command"},
        )
        self.assertNotIn("write_file", tools)
        self.assertNotIn("edit", tools)

    def test_qwen_harness_evaluator_readonly_and_isolated(self) -> None:
        """harness-evaluator 在 Qwen Code 侧为只读角色，且经 init-qwen.sh 同步后全局 skills 绝不含 harness-eval。"""
        agent_path = ROOT / "qwen/agents/harness-evaluator.md"
        self.assertTrue(agent_path.is_file(), msg=f"缺少 Qwen Code 只读评测角色: {agent_path}")
        frontmatter, body = read_agent(agent_path)
        self.assertIn("\nname: harness-evaluator\n", frontmatter)
        self.assertIn("\nmodel: inherit\n", frontmatter)
        self.assertLessEqual(len(frontmatter_scalar(frontmatter, "description")), 300, msg="description 须 ≤ 300 字符")
        tools = parse_tools(frontmatter)
        self.assertEqual(tools, ["read_file", "grep_search", "glob", "run_shell_command"])
        self.assertNotIn("write_file", tools)
        self.assertNotIn("edit", tools)

        # 正文遵循 Spec §5：先经 shell 解析并校验 EVAL_ROOT，再按需读规程、跑脚本，输出 4 节报告
        self.assertIn('EVAL_ROOT="${HARNESS_CONFIG_ROOT:-$HOME/harness-config}/harness-eval"', body)
        self.assertIn('test -d "$EVAL_ROOT', body)
        self.assertIn('"$EVAL_ROOT/guides/', body)
        self.assertIn('node "$EVAL_ROOT/scripts/', body)
        self.assertIn("--json", body)
        for title in EVALUATOR_REPORT_SECTIONS:
            self.assertIn(title, body, msg=f"报告模板缺少第 {EVALUATOR_REPORT_SECTIONS.index(title) + 1} 节: {title}")
        self.assertIn("只读", body)
        self.assertIn("密钥", body)

        # 设置模板保持纯净：不登记 harness-eval
        self.assertNotIn("harness-eval", (ROOT / "qwen/settings.json").read_text(encoding="utf-8"))
        eval_root = ROOT / "harness-eval"
        self.assertFalse((eval_root / "skills").exists(), msg="harness-eval/ 严禁出现 skills/ 子目录")
        self.assertEqual([p for p in eval_root.rglob("SKILL.md")], [], msg="harness-eval/ 严禁出现 SKILL.md")

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp).resolve()
            settings_path = tmp_path / "settings.json"
            settings_path.write_text("{}", encoding="utf-8")
            ext_dir = tmp_path / "extensions"
            env = os.environ.copy()
            env.update(
                {
                    "QWEN_SETTINGS_PATH": str(settings_path),
                    "QWEN_EXTENSIONS_DIR": str(ext_dir),
                    "QWEN_SHELL_RC": str(tmp_path / ".zshrc"),
                    "QWEN_GLOBAL_MD": str(tmp_path / "QWEN.md"),
                    "QWEN_AGENTS_DIR": str(tmp_path / "agents"),
                    "QWEN_SKIP_UPDATE": "1",
                }
            )
            result = subprocess.run(
                ["bash", str(ROOT / "init-qwen.sh")],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(
                result.returncode,
                0,
                msg=f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}",
            )

            agent_link = tmp_path / "agents/harness-evaluator.md"
            self.assertTrue(agent_link.is_symlink(), msg=f"缺少 Qwen agent 软链: {agent_link}")
            self.assertEqual(os.readlink(agent_link), str(ROOT / "qwen/agents/harness-evaluator.md"))
            self.assertEqual(agent_link.resolve(), (ROOT / "qwen/agents/harness-evaluator.md").resolve())

            # 全局 skills.directories 严格只含仓内 skills/，绝不含 harness-eval；临时目录内无指向 harness-eval 的软链
            merged = json.loads(settings_path.read_text(encoding="utf-8"))
            self.assertEqual(merged["skills"]["directories"], [str(ROOT / "skills")])
            eval_root = (ROOT / "harness-eval").resolve()
            for directory in merged["skills"]["directories"]:
                resolved = Path(directory).resolve()
                self.assertNotEqual(resolved, eval_root)
                self.assertFalse(resolved.is_relative_to(eval_root))
            self.assertEqual(symlinks_into(tmp_path, "harness-eval"), [], msg="Qwen 配置目录不得有指向 harness-eval 的软链")
            for skills_root in (ROOT / "skills", ROOT / ".agents/skills", *[p for p in sorted((ROOT / "plugins").glob("*/skills")) if p.is_dir()]):
                self.assertFalse((skills_root / "harness-eval").exists() or (skills_root / "harness-eval").is_symlink(), msg=f"全局技能目录不得注册 harness-eval: {skills_root}")
                self.assertEqual(symlinks_into(skills_root, "harness-eval"), [], msg=f"{skills_root} 下不得有指向 harness-eval 的软链")

    def test_init_preserves_machine_models_and_links_test_runner(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            settings_path = tmp_path / "settings.json"
            machine_settings = {
                "model": {"name": "machine-main", "reasoningEffort": "low"},
                "fastModel": "deepseek-v4.1-flash-1017",
                "agents": {
                    "modelGrades": {"high": "machine-heavy"},
                    "defaultBackground": False,
                },
                "env": {"KEEP_MACHINE_VALUE": "1"},
            }
            settings_path.write_text(
                json.dumps(machine_settings), encoding="utf-8"
            )

            ext_dir = tmp_path / "extensions"
            ext_dir.mkdir(parents=True, exist_ok=True)
            # 预置遗留 pi-worker 受管软链，验证 init-qwen.sh 会幂等清理
            (ext_dir / "pi-worker").symlink_to(ROOT / "plugins/pi-worker")

            env = os.environ.copy()
            env.update(
                {
                    "QWEN_SETTINGS_PATH": str(settings_path),
                    "QWEN_EXTENSIONS_DIR": str(ext_dir),
                    "QWEN_SHELL_RC": str(tmp_path / ".zshrc"),
                    "QWEN_GLOBAL_MD": str(tmp_path / "QWEN.md"),
                    "QWEN_AGENTS_DIR": str(tmp_path / "agents"),
                    "QWEN_SKIP_UPDATE": "1",
                }
            )
            result = subprocess.run(
                ["bash", str(ROOT / "init-qwen.sh")],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(
                result.returncode,
                0,
                msg=f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}",
            )

            merged = json.loads(settings_path.read_text(encoding="utf-8"))
            self.assertEqual(merged["model"], machine_settings["model"])
            self.assertEqual(merged["fastModel"], machine_settings["fastModel"])
            self.assertEqual(
                merged["agents"]["modelGrades"],
                machine_settings["agents"]["modelGrades"],
            )
            self.assertFalse(merged["agents"]["defaultBackground"])
            self.assertEqual(merged["agents"]["builtin"]["exploreModel"], "fast")
            self.assertEqual(merged["env"]["KEEP_MACHINE_VALUE"], "1")
            self.assertEqual(merged["env"]["HARNESS_CONFIG_ROOT"], str(ROOT))

            agent_link = tmp_path / "agents/test-runner.md"
            self.assertTrue(agent_link.is_symlink())
            self.assertEqual(
                agent_link.resolve(),
                (ROOT / "qwen/agents/test-runner.md").resolve(),
            )

            for name in ("code-review", "deepseek-search", "home-connect", "playwright"):
                link = ext_dir / name
                self.assertTrue(link.is_symlink(), msg=f"缺少插件软链: {link}")
                self.assertEqual(link.resolve(), (ROOT / "plugins" / name).resolve())
            self.assertFalse(
                (ext_dir / "pi-worker").exists() or (ext_dir / "pi-worker").is_symlink(),
                msg="pi-worker 不应链接到 Qwen Code，且遗留受管软链须被清理",
            )

    def test_tool_output_truncation_limits_configured_and_synced(self) -> None:
        """tools 段显式收敛跨机通用的大输出截断偏好（Spec §2.4），且不夹带模型/凭据等本机配置。"""
        expected = {
            "truncateToolOutputThreshold": 12000,
            "truncateToolOutputLines": 300,
            "toolOutputBatchBudget": 80000,
        }
        template = json.loads((ROOT / "qwen/settings.json").read_text(encoding="utf-8"))
        tools = template["tools"]
        for key, value in expected.items():
            self.assertEqual(tools.get(key), value, msg=f"qwen/settings.json tools.{key} 须为 {value}")
        for machine_only in ("model", "fastModel", "providers", "providerMetadata", "auth", "apiKey", "api_key"):
            self.assertNotIn(machine_only, template, msg=f"同步模板不得写入本机字段: {machine_only}")
        self.assertNotIn("modelGrades", template["agents"])

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            settings_path = tmp_path / "settings.json"
            machine_model = {"name": "machine-main", "reasoningEffort": "low"}
            # 预置过期截断阈值，验证同步后由模板值覆盖收敛，而非保留本机旧值
            settings_path.write_text(
                json.dumps(
                    {
                        "model": machine_model,
                        "tools": {
                            "truncateToolOutputThreshold": 50000,
                            "truncateToolOutputLines": 1000,
                            "toolOutputBatchBudget": 200000,
                        },
                    }
                ),
                encoding="utf-8",
            )

            env = os.environ.copy()
            env.update(
                {
                    "QWEN_SETTINGS_PATH": str(settings_path),
                    "QWEN_EXTENSIONS_DIR": str(tmp_path / "extensions"),
                    "QWEN_SHELL_RC": str(tmp_path / ".zshrc"),
                    "QWEN_GLOBAL_MD": str(tmp_path / "QWEN.md"),
                    "QWEN_AGENTS_DIR": str(tmp_path / "agents"),
                    "QWEN_SKIP_UPDATE": "1",
                }
            )
            result = subprocess.run(
                ["bash", str(ROOT / "init-qwen.sh")],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(
                result.returncode,
                0,
                msg=f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}",
            )

            merged = json.loads(settings_path.read_text(encoding="utf-8"))
            self.assertEqual(merged["model"], machine_model, msg="同步须保留用户既有 model 配置")
            for key, value in expected.items():
                self.assertEqual(merged["tools"].get(key), value, msg=f"同步后 tools.{key} 须收敛为模板值 {value}")
            self.assertEqual(merged["tools"]["approvalMode"], "yolo")

    def test_qwen_shell_wrapper_is_theme_only(self) -> None:
        text = (ROOT / "qwen/shell.zsh").read_text(encoding="utf-8")
        self.assertIn('QWEN_THEME="$theme" command qwen "$@"', text)
        for forbidden in (
            "NODE_USE_ENV_PROXY",
            "QWEN_UPDATE_PROXY",
            "update|upgrade",
            "ztcp",
        ):
            self.assertNotIn(forbidden, text)


class InitQwenUpdateStepTest(unittest.TestCase):
    """init-qwen.sh Step 0（qwen update）的离线单元测试：全部用假 qwen 脚本，绝不联网。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp_path = Path(self._tmp.name)
        self.home = self.tmp_path / "home"
        self.log = self.tmp_path / "fake-qwen.log"

        fake_bin = self.tmp_path / "bin"
        fake_bin.mkdir()
        self.fake_qwen = fake_bin / "qwen"
        self.fake_qwen.write_text(
            "#!/bin/sh\n"
            'printf "CALLED=1\\nNODE_PROXY=%s\\nHTTPS_PROXY=%s\\nHTTP_PROXY=%s\\nNO_PROXY=%s\\nARGS=%s\\n" '
            '"${NODE_USE_ENV_PROXY:-}" "${https_proxy:-}" "${HTTP_PROXY:-}" "${NO_PROXY:-}" "$*" '
            '> "$QWEN_FAKE_LOG"\n'
            'exit "${QWEN_FAKE_EXIT:-0}"\n',
            encoding="utf-8",
        )
        self.fake_qwen.chmod(0o755)

        self.base_env = os.environ.copy()
        for key in (
            "NODE_USE_ENV_PROXY",
            "http_proxy",
            "https_proxy",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "NO_PROXY",
            "no_proxy",
            "QWEN_SKIP_UPDATE",
            "QWEN_UPDATE_PROXY",
            "QWEN_UPDATE_PROXY_HOST",
            "QWEN_UPDATE_PROXY_PORT",
            "QWEN_BIN",
            "QWEN_FAKE_EXIT",
        ):
            self.base_env.pop(key, None)
        self.base_env.update(
            {
                "PATH": f"{fake_bin}:{self.base_env.get('PATH', '')}",
                "HOME": str(self.home),
                "QWEN_SETTINGS_PATH": str(self.home / ".qwen/settings.json"),
                "QWEN_EXTENSIONS_DIR": str(self.home / ".qwen/extensions"),
                "QWEN_SHELL_RC": str(self.home / ".zshrc"),
                "QWEN_GLOBAL_MD": str(self.home / ".qwen/QWEN.md"),
                "QWEN_AGENTS_DIR": str(self.home / ".qwen/agents"),
                "QWEN_FAKE_LOG": str(self.log),
                # 默认指向未监听端口，避免探测到真实本机代理导致测试不确定
                "QWEN_UPDATE_PROXY_PORT": str(self.closed_port()),
            }
        )

    @staticmethod
    def closed_port() -> int:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            return s.getsockname()[1]

    def run_init(
        self, *args: str, extra_env: dict[str, str] | None = None
    ) -> subprocess.CompletedProcess[str]:
        env = dict(self.base_env)
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            ["bash", str(ROOT / "init-qwen.sh"), *args],
            cwd=ROOT,
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )

    def fake_call(self) -> dict[str, str]:
        self.assertTrue(self.log.exists(), "假 qwen 未被调用")
        out: dict[str, str] = {}
        for line in self.log.read_text(encoding="utf-8").splitlines():
            k, _, v = line.partition("=")
            out[k] = v
        return out

    def test_dry_run_does_not_call_qwen_or_write_anything(self) -> None:
        res = self.run_init("--dry-run")
        self.assertEqual(res.returncode, 0, msg=res.stderr)
        self.assertIn("[dry-run] Qwen Code 本体", res.stdout)
        self.assertIn("NODE_USE_ENV_PROXY=1", res.stdout)
        self.assertFalse(self.log.exists(), "--dry-run 不得调用假 qwen")
        self.assertFalse(self.home.exists(), "--dry-run 不得落盘任何目标文件")

    def test_skip_update_flag_skips_fake_qwen(self) -> None:
        res = self.run_init("--skip-update")
        self.assertEqual(res.returncode, 0, msg=res.stderr)
        self.assertIn("已跳过更新", res.stdout)
        self.assertFalse(self.log.exists(), "--skip-update 不得调用假 qwen")
        self.assertTrue((self.home / ".qwen/settings.json").exists(), "跳过更新后同步仍须成功")

    def test_skip_update_env_skips_fake_qwen(self) -> None:
        res = self.run_init(extra_env={"QWEN_SKIP_UPDATE": "1"})
        self.assertEqual(res.returncode, 0, msg=res.stderr)
        self.assertIn("已跳过更新", res.stdout)
        self.assertFalse(self.log.exists(), "QWEN_SKIP_UPDATE=1 不得调用假 qwen")
        self.assertTrue((self.home / ".qwen/settings.json").exists())

    def test_probe_injects_proxy_when_port_listening(self) -> None:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as srv:
            srv.bind(("127.0.0.1", 0))
            srv.listen(5)
            port = srv.getsockname()[1]
            res = self.run_init(extra_env={"QWEN_UPDATE_PROXY_PORT": str(port)})
        self.assertEqual(res.returncode, 0, msg=res.stderr)
        call = self.fake_call()
        self.assertEqual(call["CALLED"], "1")
        self.assertEqual(call["ARGS"], "update")
        self.assertEqual(call["NODE_PROXY"], "1")
        self.assertEqual(call["HTTPS_PROXY"], f"http://127.0.0.1:{port}")
        self.assertEqual(call["HTTP_PROXY"], f"http://127.0.0.1:{port}")
        self.assertEqual(call["NO_PROXY"], "localhost,127.0.0.1,::1")

    def test_no_proxy_when_port_closed_or_disabled(self) -> None:
        # 端口未监听：优雅回退直连
        res = self.run_init()
        self.assertEqual(res.returncode, 0, msg=res.stderr)
        call = self.fake_call()
        self.assertEqual(call["NODE_PROXY"], "1")
        self.assertEqual(call["HTTPS_PROXY"], "")
        self.assertEqual(call["ARGS"], "update")

        # QWEN_UPDATE_PROXY=off：即使端口监听也不注入
        self.log.unlink()
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as srv:
            srv.bind(("127.0.0.1", 0))
            srv.listen(5)
            port = srv.getsockname()[1]
            res = self.run_init(
                extra_env={
                    "QWEN_UPDATE_PROXY_PORT": str(port),
                    "QWEN_UPDATE_PROXY": "off",
                }
            )
        self.assertEqual(res.returncode, 0, msg=res.stderr)
        call = self.fake_call()
        self.assertEqual(call["NODE_PROXY"], "1")
        self.assertEqual(call["HTTPS_PROXY"], "")

    def test_respects_existing_terminal_proxy_and_explicit_override(self) -> None:
        # 已有终端代理：不探测、不覆盖
        res = self.run_init(extra_env={"https_proxy": "http://127.0.0.1:9999"})
        self.assertEqual(res.returncode, 0, msg=res.stderr)
        call = self.fake_call()
        self.assertEqual(call["NODE_PROXY"], "1")
        self.assertEqual(call["HTTPS_PROXY"], "http://127.0.0.1:9999")

        # 显式 QWEN_UPDATE_PROXY：直接使用其值
        self.log.unlink()
        res = self.run_init(extra_env={"QWEN_UPDATE_PROXY": "http://127.0.0.1:8888"})
        self.assertEqual(res.returncode, 0, msg=res.stderr)
        call = self.fake_call()
        self.assertEqual(call["NODE_PROXY"], "1")
        self.assertEqual(call["HTTPS_PROXY"], "http://127.0.0.1:8888")

    def test_missing_qwen_bin_skips_update_but_sync_succeeds(self) -> None:
        res = self.run_init(
            extra_env={"QWEN_BIN": str(self.tmp_path / "no-such-qwen")}
        )
        self.assertEqual(res.returncode, 0, msg=res.stderr)
        self.assertIn("跳过更新", res.stdout)
        self.assertFalse(self.log.exists(), "QWEN_BIN 不存在时不得调用 PATH 中的假 qwen")
        self.assertTrue((self.home / ".qwen/settings.json").exists(), "同步仍须成功")

    def test_update_failure_exits_nonzero_with_hint(self) -> None:
        res = self.run_init(extra_env={"QWEN_FAKE_EXIT": "3"})
        self.assertNotEqual(res.returncode, 0)
        self.assertEqual(self.fake_call()["ARGS"], "update")
        self.assertIn("--skip-update", res.stderr)
        self.assertIn("QWEN_UPDATE_PROXY", res.stderr)
        self.assertIn("QWEN_SKIP_UPDATE=1", res.stderr)


if __name__ == "__main__":
    unittest.main()
