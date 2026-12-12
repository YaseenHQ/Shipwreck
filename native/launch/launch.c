/*
 * shipwreck-launch: run one command inside a Job Object that ends the whole
 * process tree when this launcher ends, however it ends.
 *
 *   shipwreck-launch.exe <absolute command> [args...]
 *   shipwreck-launch.exe --cmdline <command line>
 *
 * - The job has JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and no breakaway flags,
 *   so no descendant can leave it.
 * - The child starts suspended, is assigned to the job, then resumed, so it
 *   cannot start a process before it is contained.
 * - stdin, stdout and stderr are passed through; the working directory and
 *   environment are the launcher's own.
 * - A .cmd or .bat target runs as `%ComSpec% /d /s /c "..."` inside the job.
 * - --cmdline runs the rest of the launcher's own command line, exactly as
 *   written, as `%ComSpec% /d /s /c "<rest>"`. Requoting it argument by
 *   argument would leave CommandLineToArgvW escapes (\") that cmd.exe passes
 *   on to the program.
 * - The launcher exits with the child's exit code. When it exits, or is
 *   killed, or its parent dies and takes it down, the job handle closes and
 *   the kernel terminates everything left in the job.
 *
 * Build: node native/launch/build.js (MSVC, or clang/mingw for cross builds).
 */
#define WIN32_LEAN_AND_MEAN
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#include <windows.h>
#include <stdio.h>
#include <wchar.h>

static int ends_with_ci(const wchar_t *s, const wchar_t *suffix) {
  size_t n = wcslen(s), m = wcslen(suffix);
  return n >= m && _wcsicmp(s + n - m, suffix) == 0;
}

/* Characters that need quoting; cmd.exe also interprets its metacharacters. */
static int needs_quotes(const wchar_t *arg, int for_cmd) {
  if (!*arg) return 1;
  for (const wchar_t *p = arg; *p; p++) {
    if (*p == L' ' || *p == L'\t' || *p == L'\n' || *p == L'\v' || *p == L'"') return 1;
    if (for_cmd && wcschr(L"&|<>^%!(),;=", *p)) return 1;
  }
  return 0;
}

/* Worst case: every character is a backslash before a quote, plus quotes. */
static size_t quoted_max(const wchar_t *arg) { return wcslen(arg) * 2 + 3; }

/* Append arg quoted by the CommandLineToArgvW rules. Returns the new end. */
static wchar_t *append_arg(wchar_t *out, const wchar_t *arg, int for_cmd) {
  if (!needs_quotes(arg, for_cmd)) {
    size_t n = wcslen(arg);
    wmemcpy(out, arg, n);
    return out + n;
  }
  *out++ = L'"';
  for (const wchar_t *p = arg;; p++) {
    size_t backslashes = 0;
    while (*p == L'\\') {
      backslashes++;
      p++;
    }
    if (!*p) {
      /* Double trailing backslashes so the closing quote stays a quote. */
      for (size_t i = 0; i < backslashes * 2; i++) *out++ = L'\\';
      break;
    }
    if (*p == L'"') {
      for (size_t i = 0; i < backslashes * 2 + 1; i++) *out++ = L'\\';
    } else {
      for (size_t i = 0; i < backslashes; i++) *out++ = L'\\';
    }
    *out++ = *p;
  }
  *out++ = L'"';
  return out;
}

/* Skip argv[0] as CommandLineToArgvW reads it (quoted, or up to whitespace) and the blanks after it. */
static const wchar_t *skip_first(const wchar_t *p) {
  if (*p == L'"') {
    p++;
    while (*p && *p != L'"') p++;
    if (*p) p++;
  } else {
    while (*p && *p != L' ' && *p != L'\t') p++;
  }
  while (*p == L' ' || *p == L'\t') p++;
  return p;
}

static int fail(const wchar_t *what, const wchar_t *target, int code) {
  fwprintf(stderr, L"shipwreck-launch: %ls %ls (error %lu)\n", what, target, GetLastError());
  return code;
}

int wmain(int argc, wchar_t **argv) {
  if (argc < 2) {
    fwprintf(stderr, L"usage: shipwreck-launch <command> [args...]\n");
    return 2;
  }
  const wchar_t *target = argv[1];
  /* The tail after "--cmdline ", verbatim; argv[1] is that switch only when it comes first. */
  const wchar_t *raw = NULL;
  if (wcscmp(target, L"--cmdline") == 0) {
    raw = skip_first(GetCommandLineW());
    if (wcsncmp(raw, L"--cmdline", 9) != 0 || (raw[9] != L' ' && raw[9] != L'\t')) {
      fwprintf(stderr, L"usage: shipwreck-launch --cmdline <command line>\n");
      return 2;
    }
    raw = skip_first(raw);
    if (!*raw) {
      fwprintf(stderr, L"usage: shipwreck-launch --cmdline <command line>\n");
      return 2;
    }
    target = raw;
  }
  int via_cmd = raw || ends_with_ci(target, L".cmd") || ends_with_ci(target, L".bat");

  wchar_t comspec[MAX_PATH];
  if (via_cmd) {
    DWORD n = GetEnvironmentVariableW(L"ComSpec", comspec, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) {
      UINT m = GetSystemDirectoryW(comspec, MAX_PATH - 9);
      if (m == 0 || m >= MAX_PATH - 9) return fail(L"cannot find cmd.exe for", target, 126);
      wcscat_s(comspec, MAX_PATH, L"\\cmd.exe");
    }
  }

  size_t cap = 64 + (via_cmd ? wcslen(comspec) : 0);
  if (raw) cap += wcslen(raw);
  else
    for (int i = 1; i < argc; i++) cap += quoted_max(argv[i]) + 1;
  wchar_t *line = (wchar_t *)HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, cap * sizeof(wchar_t));
  if (!line) return fail(L"out of memory starting", target, 126);

  wchar_t *out = line;
  if (via_cmd) {
    /* /s strips the outer quotes and runs the rest verbatim. */
    static const wchar_t switches[] = L" /d /s /c \"";
    out = append_arg(out, comspec, 0);
    wmemcpy(out, switches, wcslen(switches));
    out += wcslen(switches);
  }
  if (raw) {
    size_t n = wcslen(raw);
    wmemcpy(out, raw, n);
    out += n;
  } else {
    for (int i = 1; i < argc; i++) {
      if (i > 1) *out++ = L' ';
      out = append_arg(out, argv[i], via_cmd);
    }
  }
  if (via_cmd) *out++ = L'"';
  *out = 0;

  HANDLE job = CreateJobObjectW(NULL, NULL);
  if (!job) return fail(L"cannot create a job for", target, 126);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
  ZeroMemory(&limits, sizeof limits);
  /* KILL_ON_JOB_CLOSE only: no BREAKAWAY_OK, no SILENT_BREAKAWAY_OK. */
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits)) {
    return fail(L"cannot configure the job for", target, 126);
  }

  STARTUPINFOW si;
  ZeroMemory(&si, sizeof si);
  si.cb = sizeof si;
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
  si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
  si.hStdError = GetStdHandle(STD_ERROR_HANDLE);

  PROCESS_INFORMATION pi;
  ZeroMemory(&pi, sizeof pi);
  const wchar_t *app = via_cmd ? comspec : target;
  if (!CreateProcessW(app, line, NULL, NULL, TRUE, CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                      NULL, NULL, &si, &pi)) {
    return fail(L"cannot start", target, 127);
  }
  if (!AssignProcessToJobObject(job, pi.hProcess)) {
    TerminateProcess(pi.hProcess, 1);
    return fail(L"cannot contain", target, 126);
  }
  ResumeThread(pi.hThread);
  CloseHandle(pi.hThread);
  HeapFree(GetProcessHeap(), 0, line);

  WaitForSingleObject(pi.hProcess, INFINITE);
  DWORD code = 1;
  GetExitCodeProcess(pi.hProcess, &code);
  /* Returning closes the job handle: whatever the command left running ends now. */
  return (int)code;
}
