import { join } from "node:path";

export interface EditorInstall { readonly id: string; readonly label: string; readonly user: string; readonly extensions: string }
/** Stable-profile paths. Detection never launches another editor or reads its secret store. */
export function editorPaths(options: { readonly platform: NodeJS.Platform; readonly home: string; readonly appData?: string; readonly xdgConfigHome?: string }): EditorInstall[] {
  const { platform, home } = options;
  const config = platform === "darwin" ? join(home, "Library", "Application Support") : platform === "win32" ? options.appData ?? join(home, "AppData", "Roaming") : options.xdgConfigHome ?? join(home, ".config");
  return [
    { id: "vscode", label: "VS Code", folder: "Code", extensions: ".vscode" },
    { id: "cursor", label: "Cursor", folder: "Cursor", extensions: ".cursor" },
    { id: "kiro", label: "Kiro", folder: "Kiro", extensions: ".kiro" },
  ].map(({ id, label, folder, extensions }) => ({ id, label, user: join(config, folder, "User"), extensions: join(home, extensions, "extensions") }));
}
