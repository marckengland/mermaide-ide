# Config migration fixtures (R52.1)

`v0/` holds one legacy (unversioned) file per format that has a v0, as it would be found in a
`.mermaide/` folder; `migrations.test.ts` copies each into place, loads it, and checks the v1
result, its `.bak-v0` backup, and the log. `newer/` holds files from a later Mermaide (version 2),
which load read-only and are never rewritten.

When a format gets a version 2, add `v1/` fixtures for it next to these (every earlier version
keeps its fixtures).
