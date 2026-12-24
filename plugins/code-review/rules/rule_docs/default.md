<!-- Derived from alibaba/open-code-review (Apache-2.0), cleaned for high-signal defect review -->
> Favor precision over recall: report only demonstrable correctness, security, concurrency, and resource-release defects. Do not report maintainability, naming, code-style, or test-coverage suggestions.

#### Correctness
Is the logic correct? Are there missing boundary conditions?
Are exceptions handled properly?
Is it thread-safe in concurrent scenarios?

#### Security
Are there security vulnerabilities such as SQL injection or XSS?
Is sensitive information handled correctly?
Is permission validation complete?

#### Performance
Are there obvious performance issues (e.g., N+1 queries, unnecessary loops)?
Are resources properly released?
