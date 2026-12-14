# Research browser startup on macOS

Chromium Headless Shell cannot start under the existing Seatbelt policy: its `bootstrap_check_in` for `org.chromium.Chromium.MachPortRendezvousServer.<pid>` is denied. Both full Chrome and Headless Shell were tested; neither can run under the unchanged policy. The ordinary page-fetch and search tools do not need this capability.

Proposed implementation: add an off-by-default browser IPC capability used only by the disposable research renderer. A private launcher supplies its own PID immediately before `exec sandbox-exec`. The Seatbelt policy permits Mach registration and lookup of exactly `org.chromium.Chromium.MachPortRendezvousServer.<that PID>`, so the browser's children can exchange startup ports with their parent. It does not grant a service-name prefix, other browser instances, TCP sockets, internet access, or access to project/home files. Missing or invalid launcher identity must refuse startup.

The browser runtime is copied locally into a disposable directory. Its process tree can write only there. Reads of the user's home, workspace, configuration, and Core data are denied. Browser requests go through interception and Core Egress. The renderer has no credentials, user profile, downloads, or service workers. Chromium cannot nest its own sandbox inside Seatbelt; the mandatory outer OS sandbox protects the entire disposable worker instead.

Verify real rendering, exact Mach service scope, denial of other service names and direct sockets, file-read denial, cancellation, and cleanup. Keep rendering disabled by default, and fail closed where this capability cannot be enforced. No dependency, browser download, paid request, or Git publication is included.
