<!-- Derived from alibaba/open-code-review (Apache-2.0), cleaned for high-signal defect review -->
> Favor precision over recall: report only configuration defects with a concrete consequence (duplicate keys overriding values, malformed pairs, unescaped special characters, plaintext secrets); do not report key spelling, ordering, or formatting.

#### Configuration Error Detection
- Duplicate key definitions within the visible scope of the current file causing configuration override issues
- Malformed key-value pairs (missing equals sign, extra whitespace, etc.)
- Special characters not properly escaped (e.g., backslashes in paths, Unicode characters, etc.)

#### Critical Security Issues
- Sensitive information (passwords, API keys, database connection strings, etc.) stored in plaintext
