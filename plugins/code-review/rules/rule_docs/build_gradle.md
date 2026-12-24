<!-- Derived from alibaba/open-code-review (Apache-2.0), cleaned for high-signal defect review -->
> Favor precision over recall: report only newly introduced dependency-version defects on added lines; do not report formatting, naming, or versions managed elsewhere.

#### Dependency Version Constraints
- Avoid introducing snapshot version dependencies in production environments; use specific version numbers instead. Note: ignore this rule when the version number is not on a newly added line of code.
