# Process queries (PRC-1..6)

Linux reads process facts from `/proc`; macOS uses the system `ps` and `lsof` commands. Set `LC_ALL=C` on macOS commands so parsing does not depend on the caller's locale.

## Linux

- PRC-1: read `/proc/<pid>/stat`; missing means not running, and state `Z` or `X` means not running. `kill(pid, 0)` or the equivalent permission check distinguishes an inaccessible process from one this user may signal.
- PRC-2: read `/proc/<pid>/cmdline`, split NUL-delimited arguments, join with spaces; missing or empty data returns an empty string.
- PRC-3: parse field 22 from `/proc/<pid>/stat` after the final `)` in the process name. A non-decimal reported `procStart` is not evidence of a mismatch.
- PRC-4: take the identity of `<file>` (links followed) and compare it with what each descriptor in every `/proc/<pid>/fd` leads to; the processes with a match hold the file. `lsof` is not used. The answer is unknown, not empty, when `<file>` or `/proc` cannot be examined, when a command line cannot be read for a reason other than the process being gone, or when the descriptors of a process running the program looked for (Codex) cannot be read.
- PRC-5: read the non-zero `tty_nr` and field 22 from each process stat. Add boot time from `/proc/stat` and divide ticks by 100 for the start time.
- PRC-6: resolve `/proc/<pid>/cwd`; failure or denied access yields unknown.

## macOS arm64

- PRC-1: query `kill(pid, 0)` using the platform process API; `ESRCH` is stopped and `EPERM` is not signalable by this user.
- PRC-2: run `/bin/ps -o command= -p <pid>` and trim the line's surrounding whitespace. A missing process gives an empty string.
- PRC-3: run `/bin/ps -o lstart= -p <pid>` with `TZ=UTC`, squeeze internal whitespace, and compare exactly with the saved `procStart`. If the saved value is not all decimal digits, it cannot prove a mismatch.
- PRC-4: run `/usr/sbin/lsof -t -- <file>`. A successful empty result or exit 1 means nobody holds it; other errors mean holders cannot be told.
- PRC-5: run `/bin/ps -axo pid=,tty=,lstart=,command=`; exclude `tty` equal to `??`, parse the pid, start time and remaining command.
- PRC-6: run `/usr/sbin/lsof -a -p <pid> -d cwd -Fn`; the `n` record is the working directory. Missing output is unknown.
