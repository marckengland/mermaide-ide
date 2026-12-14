# Shell harness

Scratch harness from the 3.6 audit of commands hidden in arithmetic (`((…))`, `$((…))`, `$[…]`, `let`, `declare -i`, subscripts). It compares what real shells run with what `@mermaide/policy` decides, for the same command lines. It isn't part of `npm run check`.

- `cases.json`: the command lines. Each one tries to run `danger_cmd`.
- `shells.mjs`: runs every case under each shell it finds (`/bin/sh`, `/bin/dash`, `/bin/bash`, zsh, Homebrew bash) with a fake `danger_cmd` on `PATH` in a temp folder, and prints `RAN` where the shell actually ran it. Needs only Node.
- `verdicts.ts`: the policy's decision per case, twice: under a `danger_cmd*` deny (expect `deny`), and with `danger_cmd` swapped for `curl` under an `echo`/`cat` allow list (expect `ask`). Any `allow` in the first column is a bypass.
- `probe.ts`: for the command lines given as arguments, prints the decision, the commands the analyzer found, its asks, and the tree-sitter-bash parse.

The `.ts` files import the policy sources and test support by relative path, so run them from this repository after `npm ci`.

## Run locally

```sh
node scripts/shell-harness/shells.mjs
node scripts/shell-harness/verdicts.ts
node scripts/shell-harness/probe.ts '((exec danger_cmd))' 'echo $[ $(danger_cmd) ]'
```

Node 24 runs the `.ts` files directly (type stripping). A `RAN` row in `shells.mjs` whose `verdicts.ts` row isn't `deny` is a policy bug.

## Run in Docker (Linux shells)

On Debian `/bin/sh` is dash, which reads `((…))` as nested subshells; that's the case the macOS shells miss.

```sh
docker run --rm -v "$PWD/scripts/shell-harness:/h:ro" node:24.21.0-bookworm node /h/shells.mjs
```

The policy's verdicts don't depend on the host shell, so `verdicts.ts` and `probe.ts` only need to run locally.
