<!-- Derived from alibaba/open-code-review (Apache-2.0), cleaned for high-signal defect review -->
> Favor precision over recall: report only memory-safety and ownership defects demonstrable in the diff (unpaired malloc/free, double free, use-after-free, unchecked bounds). Do not report style, naming, or formatting preferences.

#### Proper malloc/free Pairing
**Key checks:**
- Every `malloc()` has a corresponding `free()`
- Avoid double-freeing the same memory block
- Set the pointer to NULL after freeing

**Example:**
```c
// Bad
char* buffer = malloc(1024);
// use buffer...
// forgot to free memory

// Good
char* buffer = malloc(1024);
if (buffer != NULL) {
    // use buffer...
    free(buffer);
    buffer = NULL;
}
```

#### Memory Leak Detection
**Key checks:**
- All allocated memory is freed before function exit
- Memory is also freed in error handling paths
- Use tools such as Valgrind for detection

#### Buffer Overflow Protection
**Key checks:**
- Check bounds before array access
- Use safe functions for string operations
- Ensure correct loop boundary conditions

**Example:**
```c
// Bad: dangerous operation
char buffer[100];
strcpy(buffer, user_input); // may overflow

// Good: safe operation
char buffer[100];
strncpy(buffer, user_input, sizeof(buffer) - 1);
buffer[sizeof(buffer) - 1] = '\0';
```

#### Safe String Operations
**Recommended safe functions:**
- `strncpy()` instead of `strcpy()`
- `strncat()` instead of `strcat()`
- `snprintf()` instead of `sprintf()`
