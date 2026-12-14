// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Ported from: openai/codex@e72da2b53805894878023d01949a25a082e0a5cb codex-rs/linux-sandbox/src/landlock.rs
//
// Modified by the Mermaide contributors: Codex's `install_filesystem_landlock_rules_on_current_thread`
// (the landlock crate, best-effort compatibility) translated to C over the raw system calls, as a
// small helper that bubblewrap starts inside the sandbox (task 3.8; design: "Sandbox", Linux row).
// Taken from landlock.rs: every filesystem right the kernel's ABI knows is handled, the whole
// filesystem is read-only (read, list, execute), /dev/null and the writable roots get every
// right, no_new_privs is set, and a ruleset the kernel can't enforce is an error.
// Added for Mermaide: the ABI is detected at run time (`--abi`) and the handled rights follow it
// (REFER from ABI 2, TRUNCATE from 3, IOCTL_DEV from 5); the terminal and a few harmless
// devices are writable too, so shells under a PTY work; and deny-read paths (credential stores,
// excluded files) are left out of the read-only grant. Landlock rules only add access, so "read
// everything except X" is built from the folders on the way to X: each of them may be listed,
// and each of their other entries gets the read-only grant. A deny-read path inside a writable
// root can't be carved out this way without making new files there unreadable, so the helper
// leaves those to bubblewrap's masks (Sandbox.wrap passes only the ones outside).
//
// Runs inside bubblewrap's namespaces: bubblewrap mounts first (Landlock forbids mounting once a
// process is restricted), then execs this helper, which restricts itself and execs the command.
//
// Usage: landlock-helper --abi
//        landlock-helper [--rw PATH]... [--deny PATH]... -- COMMAND [ARG]...
// `--abi` prints the kernel's Landlock ABI version (0 when there's none, with the reason on
// stderr). Paths must be absolute and normalized (no `.`, `..`, `//`, or trailing `/`).
// Exit status: the command's, or 125 when the helper itself fails (it never runs the command
// unrestricted), 126 when the command can't be executed, 127 when it isn't found.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

// The Landlock UAPI (include/uapi/linux/landlock.h), declared here so the helper builds against
// any kernel headers. The system call numbers are the same on every architecture.
#ifndef __NR_landlock_create_ruleset
#define __NR_landlock_create_ruleset 444
#endif
#ifndef __NR_landlock_add_rule
#define __NR_landlock_add_rule 445
#endif
#ifndef __NR_landlock_restrict_self
#define __NR_landlock_restrict_self 446
#endif

#define LL_CREATE_RULESET_VERSION (1U << 0)
#define LL_RULE_PATH_BENEATH 1

#define FS_EXECUTE (1ULL << 0)
#define FS_WRITE_FILE (1ULL << 1)
#define FS_READ_FILE (1ULL << 2)
#define FS_READ_DIR (1ULL << 3)
#define FS_REMOVE_DIR (1ULL << 4)
#define FS_REMOVE_FILE (1ULL << 5)
#define FS_MAKE_CHAR (1ULL << 6)
#define FS_MAKE_DIR (1ULL << 7)
#define FS_MAKE_REG (1ULL << 8)
#define FS_MAKE_SOCK (1ULL << 9)
#define FS_MAKE_FIFO (1ULL << 10)
#define FS_MAKE_BLOCK (1ULL << 11)
#define FS_MAKE_SYM (1ULL << 12)
#define FS_REFER (1ULL << 13)
#define FS_TRUNCATE (1ULL << 14)
#define FS_IOCTL_DEV (1ULL << 15)

/** The rights that apply to a file (a rule on a non-directory may hold only these). */
#define FS_FILE_RIGHTS (FS_EXECUTE | FS_WRITE_FILE | FS_READ_FILE | FS_TRUNCATE | FS_IOCTL_DEV)
#define FS_READ_RIGHTS (FS_EXECUTE | FS_READ_FILE | FS_READ_DIR)

struct ll_ruleset_attr {
  uint64_t handled_access_fs;
};

struct ll_path_beneath_attr {
  uint64_t allowed_access;
  int32_t parent_fd;
} __attribute__((packed));

/** Devices a command may write: the null devices, randomness, and the terminal. */
static const char *const WRITABLE_DEVICES[] = {"/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/ptmx", "/dev/pts", "/dev/shm"};

static void die(const char *what, const char *path) {
  if (path) fprintf(stderr, "landlock-helper: %s %s: %s\n", what, path, strerror(errno));
  else fprintf(stderr, "landlock-helper: %s: %s\n", what, strerror(errno));
  exit(125);
}

static void usage(const char *message) {
  fprintf(stderr, "landlock-helper: %s\nUsage: landlock-helper --abi\n       landlock-helper [--rw PATH]... [--deny PATH]... -- COMMAND [ARG]...\n", message);
  exit(125);
}

/** The kernel's Landlock ABI version, or -1 with errno set. */
static int landlock_abi(void) {
  return (int)syscall(__NR_landlock_create_ruleset, NULL, 0, LL_CREATE_RULESET_VERSION);
}

/** Every filesystem right the ABI knows. */
static uint64_t handled_for(int abi) {
  uint64_t rights = (FS_MAKE_SYM << 1) - 1;
  if (abi >= 2) rights |= FS_REFER;
  if (abi >= 3) rights |= FS_TRUNCATE;
  if (abi >= 5) rights |= FS_IOCTL_DEV;
  return rights;
}

static int normalized(const char *path) {
  size_t length = strlen(path);
  if (length == 0 || path[0] != '/') return 0;
  if (length > 1 && path[length - 1] == '/') return 0;
  if (strstr(path, "//") || strstr(path, "/./") || strstr(path, "/../")) return 0;
  if ((length >= 2 && strcmp(path + length - 2, "/.") == 0) || (length >= 3 && strcmp(path + length - 3, "/..") == 0)) return 0;
  return 1;
}

/** Whether `child` is `parent` or inside it (both normalized). */
static int within(const char *parent, const char *child) {
  if (strcmp(parent, "/") == 0) return 1;
  size_t length = strlen(parent);
  return strncmp(parent, child, length) == 0 && (child[length] == '\0' || child[length] == '/');
}

struct list {
  char **items;
  size_t count;
  size_t capacity;
};

static void push(struct list *list, char *item) {
  if (list->count == list->capacity) {
    list->capacity = list->capacity ? list->capacity * 2 : 16;
    list->items = realloc(list->items, list->capacity * sizeof(char *));
    if (!list->items) die("out of memory", NULL);
  }
  list->items[list->count++] = item;
}

static int contains(const struct list *list, const char *item) {
  for (size_t i = 0; i < list->count; i++)
    if (strcmp(list->items[i], item) == 0) return 1;
  return 0;
}

static uint64_t handled;
static int ruleset = -1;

/** Add a rule for an open O_PATH file descriptor: file rights only, unless it's a folder. */
static void add_fd(int fd, uint64_t access, const char *path) {
  struct stat info;
  if (fstat(fd, &info) != 0) die("can't stat", path);
  if (!S_ISDIR(info.st_mode)) access &= FS_FILE_RIGHTS;
  struct ll_path_beneath_attr rule = {.allowed_access = access & handled, .parent_fd = fd};
  if (rule.allowed_access == 0) return;
  if (syscall(__NR_landlock_add_rule, ruleset, LL_RULE_PATH_BENEATH, &rule, 0) != 0) die("can't add a rule for", path);
}

/** Add a rule for a path. A path that doesn't exist here is skipped (there's nothing to grant). */
static void add_path(const char *path, uint64_t access) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) {
    if (errno == ENOENT || errno == ENOTDIR || errno == EACCES) return;
    die("can't open", path);
  }
  add_fd(fd, access, path);
  close(fd);
}

static char *join(const char *folder, const char *name) {
  size_t a = strlen(folder), b = strlen(name);
  int root = strcmp(folder, "/") == 0;
  char *out = malloc(a + b + 2);
  if (!out) die("out of memory", NULL);
  memcpy(out, folder, a);
  size_t at = root ? a : a + 1;
  if (!root) out[a] = '/';
  memcpy(out + at, name, b + 1);
  return out;
}

/**
 * Read-only access everywhere except the deny-read paths: each folder on the way to one may be
 * listed, and each of its entries that's neither on the way nor denied gets read access (a
 * symlink gets none: what it points to is granted, or not, where it lives). An entry that
 * appears later in such a folder gets nothing, so it's unreadable (the safe side).
 */
static void grant_read(const struct list *deny) {
  if (deny->count == 0) {
    add_path("/", FS_READ_RIGHTS);
    return;
  }
  struct list partial = {0};
  for (size_t i = 0; i < deny->count; i++) {
    const char *path = deny->items[i];
    if (!contains(&partial, "/")) push(&partial, strdup("/"));
    for (const char *slash = strchr(path + 1, '/'); slash; slash = strchr(slash + 1, '/')) {
      char *ancestor = strndup(path, (size_t)(slash - path));
      if (contains(&partial, ancestor)) free(ancestor);
      else push(&partial, ancestor);
    }
  }
  for (size_t i = 0; i < partial.count; i++) {
    const char *folder = partial.items[i];
    int fd = open(folder, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) {
      if (errno == ENOENT || errno == ENOTDIR || errno == EACCES) continue;
      die("can't open", folder);
    }
    add_fd(fd, FS_READ_DIR, folder);
    DIR *dir = fdopendir(fd);
    if (!dir) die("can't list", folder);
    for (struct dirent *entry; (errno = 0, entry = readdir(dir));) {
      if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
      char *child = join(folder, entry->d_name);
      if (!contains(&partial, child) && !contains(deny, child)) {
        int child_fd = openat(dirfd(dir), entry->d_name, O_PATH | O_NOFOLLOW | O_CLOEXEC);
        if (child_fd >= 0) {
          struct stat info;
          if (fstat(child_fd, &info) != 0) die("can't stat", child);
          if (!S_ISLNK(info.st_mode)) add_fd(child_fd, FS_READ_RIGHTS, child);
          close(child_fd);
        } else if (errno != ENOENT && errno != EACCES) {
          die("can't open", child);
        }
      }
      free(child);
    }
    if (errno != 0) die("can't list", folder);
    closedir(dir);
  }
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--abi") == 0) {
    int abi = landlock_abi();
    if (abi < 0) {
      const char *why = errno == ENOSYS ? "this kernel has no Landlock (ENOSYS)" : errno == EOPNOTSUPP ? "Landlock is built in but not enabled at boot (EOPNOTSUPP; add landlock to the lsm= list)" : strerror(errno);
      fprintf(stderr, "landlock-helper: %s\n", why);
      printf("0\n");
      return 0;
    }
    printf("%d\n", abi);
    return 0;
  }
  struct list rw = {0}, deny_given = {0};
  int index = 1;
  for (; index < argc; index++) {
    if (strcmp(argv[index], "--") == 0) break;
    if (index + 1 >= argc) usage("an option is missing its path");
    const char *option = argv[index], *path = argv[++index];
    if (!normalized(path)) usage("paths must be absolute and normalized");
    if (strcmp(option, "--rw") == 0) push(&rw, (char *)path);
    else if (strcmp(option, "--deny") == 0) push(&deny_given, (char *)path);
    else usage("unknown option");
  }
  if (index >= argc || index + 1 >= argc) usage("no command after --");
  char **command = argv + index + 1;

  int abi = landlock_abi();
  if (abi < 1) die("Landlock isn't available", NULL);
  handled = handled_for(abi);
  struct ll_ruleset_attr attr = {.handled_access_fs = handled};
  ruleset = (int)syscall(__NR_landlock_create_ruleset, &attr, sizeof(attr), 0);
  if (ruleset < 0) die("can't create a ruleset", NULL);

  // Deny-read paths Landlock can carve out: not inside a writable root, and not inside another one.
  struct list deny = {0};
  for (size_t i = 0; i < deny_given.count; i++) {
    const char *path = deny_given.items[i];
    int skip = strcmp(path, "/") == 0;
    for (size_t j = 0; !skip && j < rw.count; j++) skip = within(rw.items[j], path);
    for (size_t j = 0; !skip && j < deny_given.count; j++) skip = j != i && within(deny_given.items[j], path) && (strcmp(deny_given.items[j], path) != 0 || j < i);
    if (!skip) push(&deny, (char *)path);
  }
  grant_read(&deny);
  for (size_t i = 0; i < sizeof(WRITABLE_DEVICES) / sizeof(*WRITABLE_DEVICES); i++) add_path(WRITABLE_DEVICES[i], handled);
  for (size_t i = 0; i < rw.count; i++) add_path(rw.items[i], handled);

  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) die("can't set no_new_privs", NULL);
  if (syscall(__NR_landlock_restrict_self, ruleset, 0) != 0) die("can't enforce the ruleset", NULL);
  close(ruleset);
  execvp(command[0], command);
  int code = errno == ENOENT ? 127 : 126;
  fprintf(stderr, "landlock-helper: %s: %s\n", command[0], strerror(errno));
  return code;
}
