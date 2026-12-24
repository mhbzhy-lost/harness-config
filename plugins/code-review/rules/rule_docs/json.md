<!-- Derived from alibaba/open-code-review (Apache-2.0), cleaned for high-signal defect review -->
> Favor precision over recall: report only JSON structural defects that change how the file is parsed or consumed (duplicate keys, invalid syntax, ambiguous scalars, leaked secrets); do not report key spelling, ordering, or formatting.

#### Syntax and Parsing
- Trailing commas after the last array element or object member, single-quoted or unquoted strings, or literal newlines inside strings — `JSON.parse` and strict loaders reject the whole file
- Comments or `NaN`/`Infinity` literals in files consumed by a strict parser rather than a JSON5/JSONC or JavaScript-capable one; confirm the consumer before reporting
- Unescaped control characters or backslashes inside strings, and escaped surrogate halves that do not form a valid pair

#### Structure and Key Integrity
- Duplicate keys within the same object: `JSON.parse` keeps the last occurrence silently, so the earlier value is overridden without any error
- Object vs array shape that differs from what the consumer expects (for example a list changed to a map keyed by id), causing runtime type errors or silent data loss
- `null` vs missing key vs empty string/array treated as equivalent by the author when the consuming code distinguishes them
- Numeric precision loss: values beyond `2^53 - 1` or numbers written as floats where identifiers must be integers, corrupted by IEEE-754 parsing

#### Security
- Secrets, tokens, or passwords committed in plaintext
- Do not report key ordering, indentation, or wording preferences
