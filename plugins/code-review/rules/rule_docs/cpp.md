<!-- Derived from alibaba/open-code-review (Apache-2.0), cleaned for high-signal defect review -->
> Favor precision over recall: report only memory-safety, ownership, and exception-safety defects demonstrable in the diff. Do not report style, naming, `auto`/`const` usage preferences, or formatting.

#### Dead Code
- Code blocks that can never be reached (e.g., branches where the condition is always false, code after a return statement)

#### Smart Pointer Usage
**Key checks:**
- Prefer `std::unique_ptr` for managing exclusively owned resources
- Use `std::shared_ptr` for managing shared resources
- Avoid using raw pointers to manage dynamic memory
- Use `std::weak_ptr` correctly to break circular references

**Example:**
```cpp
// Bad: using raw pointers
Widget* widget = new Widget();
delete widget; // easy to forget or skipped during exceptions

// Good: using smart pointers
auto widget = std::make_unique<Widget>();
// automatically destroyed, exception-safe
```

#### RAII Principle
**Key checks:**
- Resources are acquired in constructors
- Resources are released in destructors
- Use stack objects to manage resources
- Avoid manual resource management

#### Exception Handling Completeness
**Key checks:**
- Catch specific exception types rather than using ...
- Do not silently ignore errors in exception handlers
