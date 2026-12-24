<!-- Derived from alibaba/open-code-review (Apache-2.0), cleaned for high-signal defect review -->
> Favor precision over recall: report only Starlark defects with a concrete analysis-time consequence (nondeterminism, mutation of frozen values, O(N^2) depset flattening, unresolved loads or attributes, incorrect visibility). Do not report naming, documentation, formatting, or spelling preferences.

# Starlark Code Review Guide
> Guidance for AI reviewers. Starlark is a deterministic, hermetic configuration
> language (a dialect of Python) used primarily by Bazel. It is **not** Python:
> the syntax is a strict subset, but the semantics differ, and many Python
> features are intentionally absent. Unless noted, this guide assumes Bazel's
> Starlark dialect. Check the repository's Bazel version (for example in
> `.bazelversion`) before reporting version-dependent language or API issues.

## Determinism and Purity
Starlark is designed to be deterministic and side-effect free. Review code that
could break hermeticity.

**Key checks:**

- No reliance on wall-clock time, randomness, host filesystem state,
  environment variables, or network access in ordinary `.bzl` or `BUILD` code.
- Rule implementations must produce the same result for the same inputs and
  `ctx`.
- Repository rules may perform network or filesystem access, but their result
  must still be deterministic for a given set of inputs.
- No `print()` in production code (see Error Reporting).

## Recursion and Termination
**Key checks:**

- No direct or mutual recursion; Starlark rejects recursion at runtime.
- No `while` loops; Starlark has only `for` loops over finite sequences.
- Starlark `for` loops always terminate because they iterate over finite
  collections; `break` and `continue` cannot make a loop non-terminating, so
  flag excessive iteration cost instead (see Depsets and Efficiency).
- Avoid deeply nested comprehensions that make termination or cost hard to
  reason about.

## Frozen Values and Mutation
Starlark favors immutability. Only `list` and `dict` are mutable, and only
inside the evaluation context that created them. Bazel 8.1 also added a
mutable core `set` type, so `set` values are subject to the same rules.

**Key checks:**

- Do not mutate a value loaded from another `.bzl` file, a rule attribute, or a
  value returned by a rule or provider; those values are frozen.
- Do not mutate a collection while iterating over it (a dynamic error).
- Avoid mutable default arguments; defaults are evaluated once and shared
  across calls.
- Do not rely on object identity; Starlark has no `is` operator.

**Example:**

```python
# Bad: mutates a frozen value
# other.bzl
load(":defs.bzl", "registry")

def use():
    registry.append("x")  # runtime error: registry is frozen

# Good: the function owns the mutable value; loaded module globals are frozen
# after evaluation and cannot be mutated from another file
def register(name):
    registry = []
    registry.append(name)
    return registry
```

```python
# Bad: mutable default argument is shared between calls
def add(name, names=[]):
    names.append(name)
    return names

# Good: use None and create the list inside
def add(name, names=None):
    names = names or []
    names.append(name)
    return names
```

## Safe Data Handling (Python Differences)
**Key checks:**

- Ordered comparisons (`<`, `<=`, `>`, `>=`) generally require operands of the
  same type, but mixed `int`/`float` comparisons are also supported.
  `==` and `!=` may compare across types.
- Strings are not iterable; use `s.elems()` to iterate over characters.
- Dictionary literals cannot contain duplicate keys.
- Dictionary iteration order is deterministic.
- There is no implicit string concatenation; use `+`.
- Modern Bazel Starlark integers have arbitrary precision and exact integer
  arithmetic. Check bounds required by a particular API separately; do not
  assume a language-wide signed 32-bit limit.
- Use `struct()` instead of `class`; use `provider()` for rule outputs.
- Bazel 5.0 and later support lambda expressions and nested `def` statements
  in `.bzl` files. Check the repository's supported versions and file context
  before reporting these constructs; `BUILD` files restrict function definitions.
- There is no `import`; use `load()`, placed at the top of the file.
- There is no `global` or `nonlocal`.

**Example:**

```python
# Bad: Python-style exception handling does not exist
def lookup(data, key):
    try:
        return data[key]
    except KeyError:
        return None

# Good: check first and fail with a clear message
def lookup(data, key):
    if key not in data:
        fail("missing key %r in %r" % (key, data))
    return data[key]
```

## Depsets and Efficiency
**Key checks:**

- Aggregate transitive information with `depset`; do not flatten transitive
  depsets with `to_list()` inside a loop, which is O(N^2) over the dependency
  graph.
- Avoid `depset.to_list()` except for debugging.
- Build a depset in a single call; do not construct depsets inside a loop.
- Use `ctx.actions.args()` for command lines instead of flattening depsets or
  building giant strings.
- Pass depsets directly as action inputs; do not convert them to lists.

**Example:**

```python
# Bad: repeatedly flattening depsets with to_list() is O(N^2)
files = []
for dep in ctx.attr.deps:
    files += dep[MyProvider].files.to_list()

# Good: keep the depsets nested and merge once
files = depset(
    direct = ctx.files.srcs,
    transitive = [dep[MyProvider].files for dep in ctx.attr.deps],
)
```

## Error Reporting
**Key checks:**

- Use `fail()` to report validation errors and unrecoverable conditions.
- `print()` is for debugging only; it must not appear in production code, or it
  must be gated behind a hardcoded `DEBUG` flag.
- Error messages should name the offending value and the expected condition.
- Do not silently swallow errors, and do not return `None` where the caller
  expects a value without documenting that behavior.

## Loads, Symbols, and Encapsulation
**Key checks:**

- Use `load()` (not `import`), with all loads at the top of the file.
- Minimize exported symbols per `.bzl` file; mark file-private top-level
  symbols with a leading `_`.
- Use macros for simple reuse of target declarations, preferring symbolic
  macros where the supported Bazel versions allow them. Use custom rules when
  analysis-time logic, actions, or provider propagation is needed; report a
  mismatch with those needs rather than the use of a macro alone.
- Flag macro-generated helper targets that are not prefixed with the main
  target's `name` (for example `name_bar` or `_name_bar`).
- Check the effective visibility of helper targets. Targets in symbolic macros
  default to private visibility; targets in `BUILD` files or legacy macros use
  the package's `default_visibility`, falling back to private. Flag unintended
  exposure rather than the absence of an explicit visibility attribute.
- Require a `manual` tag only when a target must be excluded from wildcard
  expansion (such as `:all` or `//...`) for `build`, `test`, or `coverage`.
  The tag does not prevent explicit builds or builds as a dependency, and does
  not filter `query` wildcards. Base findings on the intended target behavior.

## Do Not Report
- Code that already avoids Python-isms correctly, such as using `==` instead of
  `is`, or `fail()` instead of `try`/`except`.
- The absence of features Starlark intentionally omits (`class`, `while`,
  `import`, recursion, and so on).

## Unresolved Symbols, Labels, and Attributes

- Wrong `load()` symbol names or label strings (these cause load or analysis
  failures).
- Unrecognized attribute names in rule or macro calls (for example `sorce` instead
  of `srcs`), because they are usually a runtime error or are silently ignored.
