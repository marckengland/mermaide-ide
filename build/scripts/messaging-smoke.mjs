/** The native setup entry is read-only and starts neither bot connections nor model work. */
export async function verifyMessagingSetup({ workbench, check, waitFor, runCommand, modelCalls }) {
  const before = modelCalls();
  await runCommand(workbench, "Mermaide: Set Up Messaging Surfaces");
  const visible = await waitFor(async () => workbench.evaluate(`Boolean([...document.querySelectorAll('.part.editor .monaco-editor[data-uri]')].find(editor=>(editor.getAttribute('data-uri')??'').startsWith('mermaide-messaging:')&&editor.textContent.replaceAll(String.fromCharCode(160),' ').includes('Messaging Surfaces')&&editor.textContent.includes('allowlisted')))`), 15000);
  check(Boolean(visible), "packaged messaging setup opens the private-bot guide in the native editor");
  const readonly = await waitFor(async () => workbench.evaluate(`Boolean([...document.querySelectorAll('.part.editor .monaco-editor[data-uri]')].find(editor=>(editor.getAttribute('data-uri')??'').startsWith('mermaide-messaging:')&&(editor.querySelector('.native-edit-context')?.getAttribute('aria-autocomplete')==='none'||editor.querySelector('textarea.inputarea')?.getAttribute('aria-readonly')==='true')))`), 15000);
  check(Boolean(readonly), "packaged messaging setup is read-only");
  check(modelCalls() === before, "packaged messaging setup makes zero model calls");
}
