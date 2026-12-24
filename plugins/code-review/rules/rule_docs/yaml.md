<!-- Derived from alibaba/open-code-review (Apache-2.0), cleaned for high-signal defect review -->
> Favor precision over recall: report only YAML structural defects that change how the file is parsed or consumed (duplicate keys, ambiguous scalars, unsafe tags, wrong indentation scope, leaked secrets); do not report key spelling, ordering, or formatting.

#### Structure and Key Integrity
- Duplicate keys within the same mapping: YAML parsers keep the last occurrence silently, so the earlier value is overridden without any error
- Tabs used for indentation or inconsistent indentation that shifts a block into the wrong nesting scope, changing which keys belong to which mapping
- Unquoted scalars that parse as a different type than intended (`no`, `yes`, `on`, `off`, `null`, `~`, octal-like `0755`, `1e3`), or values containing `: ` / leading `-` / `#` that break or truncate parsing
- Missing space after `:` in mappings, or unterminated quotes and brackets, causing load failures or key/value misinterpretation
- Anchors referencing an undefined alias, or `<<:` merge keys used where the target parser does not support them
- Multi-line block scalars with wrong indentation indicator, silently stripping or adding leading whitespace in literals

#### Dangerous Constructs and Security
- `!!python/object`, `!!python/name`, `!!js/function`, or other language-specific tags loaded with a permissive deserializer — arbitrary code execution; flag unless the loader is verified as safe
- Aliases or anchors crafted to produce a "billion laughs" expansion when the document is untrusted input
- Secrets, tokens, or passwords committed in plaintext

#### Context-Dependent Semantics
- `null`, `~`, empty value, and quoted empty string treated as equivalent by the author when the consuming loader distinguishes them
- Interpolation expressions (`${...}`, `{{ }}`) inside quoted vs unquoted scalars resolved differently by the templating engine that consumes the file; confirm the engine before reporting
- Do not report key ordering, line width, quoting style, or wording preferences
