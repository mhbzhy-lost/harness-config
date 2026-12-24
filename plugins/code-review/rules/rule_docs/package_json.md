<!-- Derived from alibaba/open-code-review (Apache-2.0), cleaned for high-signal defect review -->
> Favor precision over recall: report only newly introduced dependency defects on added lines; do not report formatting, naming, or scripts managed elsewhere.

#### Dependency Version Constraints
- Avoid introducing dependencies with a version of `latest` or `*`; use specific version numbers instead. Note: ignore this rule when the version number is not on a newly added line of code
- Dependency conflicts or duplicate declarations: the same dependency exists in both `dependencies` and `devDependencies`
- Required tool dependencies not declared: tool names such as eslint, jest, or prettier appear in `scripts` but are not listed in `devDependencies`
