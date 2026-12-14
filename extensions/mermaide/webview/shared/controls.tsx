// The VS Code-styled form controls the webviews use (@vscode-elements, which follow the active
// theme, high-contrast themes included, and are keyboard accessible). Imported one component at
// a time so each panel only bundles what it uses. Tests swap this module for plain elements.
export { default as Button } from "@vscode-elements/react-elements/dist/components/VscodeButton.js";
export { default as Badge } from "@vscode-elements/react-elements/dist/components/VscodeBadge.js";
export { default as Option } from "@vscode-elements/react-elements/dist/components/VscodeOption.js";
export { default as ProgressRing } from "@vscode-elements/react-elements/dist/components/VscodeProgressRing.js";
export { default as Select } from "@vscode-elements/react-elements/dist/components/VscodeSingleSelect.js";
export { default as TextField } from "@vscode-elements/react-elements/dist/components/VscodeTextfield.js";
