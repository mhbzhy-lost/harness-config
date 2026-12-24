<!-- Derived from alibaba/open-code-review (Apache-2.0), cleaned for high-signal defect review -->
> Favor precision over recall: report only demonstrable null-safety, coroutine-lifecycle, resource-leak, and collection-performance defects; do not report conciseness, naming, or idiom preferences.

### 1. Null Safety
- **Issue**: Nullable types not handled correctly, leading to potential `NullPointerException`.
- **Key checks**:
  - Avoid overusing `!!` (non-null assertion); prefer safe calls `?.` or the Elvis operator `?:`.
  - Ensure nullable properties from data classes or API responses are handled properly.
- **Bad example**:
  ```kotlin
  val length: Int = text!!.length // Risk: text may be null
  ```
- **Improvement**:
  ```kotlin
  val length: Int = text?.length ?: 0 // Safe handling
  ```

### Dead Code
- Code blocks that can never be reached (e.g., branches where the condition is always false, code after a return statement)

### 2. Collection Operation Optimization
- **Issue**: Inefficient collection operations causing performance problems.
- **Key checks**:
  - Prefer `Sequence` for large collections (lazy evaluation reduces intermediate objects).
- **Bad example**:
  ```kotlin
  val evenSquares = listOf(1, 2, 3).map { it * it }.filter { it % 2 == 0 } // creates intermediate collections
  ```
- **Improvement**:
  ```kotlin
  val evenSquares = listOf(1, 2, 3).asSequence()
      .map { it * it }
      .filter { it % 2 == 0 }
      .toList() // lazy evaluation
  ```


### 3. Proper Use of Coroutines
- **Issue**: Coroutine leaks or improper exception handling.
- **Key checks**:
  - Use structured concurrency (`coroutineScope` or `supervisorScope` to manage lifecycle).
  - Avoid `GlobalScope` (prone to resource leaks).
  - Exception handling: wrap `withContext` or `async` in `try/catch`.
- **Bad example**:
  ```kotlin
  GlobalScope.launch { // escapes scope, may leak
      fetchData()
  }
  ```
- **Improvement**:
  ```kotlin
  viewModelScope.launch { // structured concurrency
      try {
          withContext(Dispatchers.IO) { fetchData() }
      } catch (e: Exception) { /* handle exception */ }
  }
  ```

### 4. Resource Management and Scope Functions
- **Issue**: Resources not released.
- **Key checks**:
  - Use `use` to auto-close file/network resources (e.g., `FileInputStream().use { ... }`).
- **Bad example**:
  ```kotlin
  val file = File("path")
  val reader = BufferedReader(FileReader(file))
  // forgot to call reader.close()
  ```
- **Improvement**:
  ```kotlin
  File("path").inputStream().use { stream ->
      // resource auto-closed
  }
  ```

### 5. Performance Pitfalls
- **Issue**: Hidden performance overhead.
- **Key checks**:
  - Avoid creating objects inside loops (e.g., `Regex` instances).

### 6. Interoperability (Java Interaction)
- **Issue**: Compatibility problems when Java code calls Kotlin code.
- **Key checks**:
  - Null safety annotations: Use `@Nullable`/`@NonNull` to help Java recognize nullability.
