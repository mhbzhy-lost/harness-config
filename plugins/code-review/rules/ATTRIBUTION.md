# 规则库来源与修改声明（ATTRIBUTION）

本目录下的 `system_rules.json` 与 `rule_docs/*.md`（共 71 份多语言审查规则文档）派生自开源项目：

- 上游仓库：<https://github.com/alibaba/open-code-review>（`internal/config/rules/`）
- 许可证：**Apache License 2.0**（全文见同目录 `LICENSE-APACHE-2.0`，为上游 `LICENSE` 的原样拷贝）
- 版权声明：Copyright 2026 Alibaba
- 钉死基线 commit：`647728e4db12ec7b74e60d0a04622d416e5c8024`

上游 `system_rules.json` 的 `path_rule_map` 键顺序（75 条 glob）与 `default_rule` 原样保留，仅做文件迁移，未改语义。

## 按 Apache-2.0 §4(b) 声明的修改

依据 Apache-2.0 §4(b)，本目录中的派生文件均已在每个文件开头标注修改：

```markdown
<!-- Derived from alibaba/open-code-review (Apache-2.0), cleaned for high-signal defect review -->
```

派生文件均带有 `> Favor precision over recall: ...` 引导块，用于约束审查器“宁缺毋滥”。对本插件而言，上游规则库被**清洗为高信噪比缺陷审查版本**，具体修改类别如下：

1. **移除拼写检查类章节与条目**：删除全部 `Obvious Typos or Spelling Errors` / `Obvious Spelling Error Detection` 章节及“spelling errors in ...”条目（涉及 35 份文档）。其中原本会“在运行时失败”的标识符不匹配规则（如 MyBatis mapper `id` 与接口方法名不一致、FreeMarker 宏/变量名在渲染期报错、Starlark `load()` 符号或属性名无法解析、GitHub Actions 输入名被静默忽略）**予以保留**，并改写为运行时缺陷表述、归入更名后的章节。
2. **移除纯风格 / 命名 / 格式化 / 注释与文档类章节**：如 `Naming Conventions`、`Code Style`、`Formatting`、`Documentation`、`Comments and Documentation`、`Style & Idiom`（命名、字符串引号偏好、管道习惯用法、格式化、文档）、`Maintainability`、`Test Coverage` 等。
3. **移除 lint-only 与硬编码文案 / i18n 强约束条目**：如 `Using any type is prohibited`、`Using var is prohibited`、`Using == and != is prohibited`、`String hardcoding is prohibited`、`Hard-coded user-facing strings`、嵌套三元、重复代码抽取、注释覆盖率等——这些由 linter / 团队规范负责，不属于可验证的运行时缺陷。
4. **移除设计/习惯用法偏好章节**（Kotlin `Function and Expression Conciseness`、`Class and Object Design`、`Other Key Points`；C++ `The auto Keyword`、`const Correctness`、`STL Containers and Algorithms`；ArkTS `Resource Access Standards`；FreeMarker `Logic-in-Template Smells` 等），并对其余章节中仅属“偏好”的条目逐条删除（例如 React 内联样式、Rust 公共类型的命名/文档要求、Python `== None` 风格提示）。
5. **Dead Code 章节瘦身**：仅保留“永不可达代码”这类可验证缺陷，删除“声明但未使用的变量”“大段注释掉的代码”“仅空白/重排的改动”“为符合 styleguide 的重写”等 lint/卫生类条目。
6. **章节更名**（标题不再出现 Style/Naming/Formatting/Typo 字样，内容保留）：`Style and Structure` → `Structure and References`（Bicep/Terraform）、`Naming Conventions`（GraphQL）删除、`General TypeScript Standards` → `TypeScript Runtime Standards`、`React Best Practices` → `React Runtime Correctness`、`Code Quality Checks` → `Null and Undefined Safety`、`Internationalization and Locale-Sensitive Formatting` → `Locale-Dependent Output`、`Obvious Spelling Error Detection` → `Mapper and SQL Identifier Mismatch Detection`、`Style & Idiom` → `Module Exports`（Nushell）、Starlark 的 `load()`/属性名相关条目独立为 `Unresolved Symbols, Labels, and Attributes`。
7. **`yaml.md` / `json.md` 重写**：上游这两份文档只含“检查 key 拼写”的规则，清洗后为空；为满足“71 份文档全部非空且保留核心有效规则”的要求，改为按 YAML/JSON 解析语义编写的结构性缺陷规则（重复键、类型歧义标量、不安全 tag、截断解析、精度丢失、明文密钥等），不再包含拼写检查。
8. **统一格式**：为上游无标题的短文档（`build_gradle.md`、`pom_xml.md`、`package_json.md`）补充 `#### Dependency Version Constraints` 标题；为原本缺少 `Favor precision over recall` 引导块的 24 份文档（A 类文档）按语言补充定制引导块；压缩多余空行；对删除章节后的 Kotlin / Nushell 编号做顺延重排，Nushell 审查流程中删除 `Style pass` 步骤。
9. **保留项**：全部可验证的运行时缺陷、内存/所有权、并发/线程安全、生命周期泄漏、安全漏洞、API 误用规则，以及所有反向排除约束（`Do not report ...`）与上游参考资料链接章节均原样保留。

`tests/rules-hygiene.test.ts` 对以上约束建立门禁：合规文件与 commit 哈希、75 glob → 70 映射 + 1 default = 71 文件无缺失无孤儿、全量派生头 / precision 块 / 禁用标题与条目正则、`objc.md` 与 `arkts.md` 抽检。

## 逐文件修改统计

“删除章节数”含更名章节（更名不计入删除），“删除条目数”为清洗前后顶层条目（`-` / `*` / `[ ]`）行数差值的相反数，含嵌套缩进条目时为近似值。新增行（派生头、引导块、`yaml.md` / `json.md` 重写内容）不计入删除。

| 文档 | 删除章节数 | 删除条目数（约） |
| --- | ---: | ---: |
| `arkts.md` | 3 | 10 |
| `astro.md` | 1 | 1 |
| `bicep.md` | 2 | 2 |
| `build_gradle.md` | 0 | -1 |
| `c.md` | 2 | 5 |
| `capnp.md` | 0 | 0 |
| `cargo_toml.md` | 0 | 0 |
| `clojure.md` | 0 | 0 |
| `composer_json.md` | 0 | 0 |
| `cpp.md` | 4 | 15 |
| `csharp.md` | 0 | 0 |
| `cuda_hip.md` | 0 | 0 |
| `default.md` | 2 | 0 |
| `dhall.md` | 1 | 2 |
| `ejs_liquid_njk.md` | 0 | 0 |
| `elm.md` | 1 | 2 |
| `erb.md` | 0 | 0 |
| `freemarker.md` | 3 | 7 |
| `fsharp.md` | 0 | 0 |
| `github_config.md` | 0 | 1 |
| `github_workflows.md` | 0 | 0 |
| `go.md` | 0 | 0 |
| `graphql.md` | 2 | 5 |
| `haml_slim.md` | 0 | 0 |
| `handlebars_mustache.md` | 0 | 0 |
| `haskell.md` | 1 | 2 |
| `java.md` | 1 | 5 |
| `jinja.md` | 0 | 0 |
| `json.md` | 0 | -9 |
| `jsonnet.md` | 0 | 0 |
| `julia.md` | 1 | 2 |
| `kotlin.md` | 8 | 24 |
| `mapper_dao_xml.md` | 1 | 0 |
| `matlab.md` | 3 | 22 |
| `move.md` | 0 | 0 |
| `move_toml.md` | 0 | 0 |
| `nim.md` | 0 | 0 |
| `nix.md` | 0 | 0 |
| `nushell.md` | 7 | 28 |
| `objc.md` | 0 | 0 |
| `ocaml.md` | 0 | 0 |
| `package_json.md` | 0 | 0 |
| `php.md` | 0 | 0 |
| `po.md` | 0 | 0 |
| `pom_xml.md` | 0 | -1 |
| `pot.md` | 0 | 0 |
| `powershell.md` | 0 | 0 |
| `prisma.md` | 0 | 0 |
| `properties.md` | 1 | 1 |
| `protobuf.md` | 1 | 2 |
| `pug.md` | 0 | 0 |
| `python.md` | 1 | 5 |
| `r.md` | 0 | 0 |
| `rego.md` | 2 | 2 |
| `ruby.md` | 0 | 0 |
| `rust.md` | 1 | 3 |
| `scala.md` | 0 | 0 |
| `shader.md` | 1 | 2 |
| `solidity.md` | 1 | 2 |
| `sql.md` | 0 | 0 |
| `starlark.md` | 4 | 22 |
| `swift.md` | 0 | 0 |
| `tera.md` | 0 | 0 |
| `terraform.md` | 2 | 2 |
| `thrift.md` | 0 | 0 |
| `ts_js_tsx_jsx.md` | 3 | 12 |
| `verilog.md` | 1 | 0 |
| `vhdl.md` | 1 | 0 |
| `vyper.md` | 2 | 2 |
| `yaml.md` | 0 | -12 |
| `zig.md` | 0 | 0 |