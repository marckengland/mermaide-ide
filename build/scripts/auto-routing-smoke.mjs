import { createClient, RoutingReport, Session, Turn } from '@mermaide/protocol';
import { requestAttachCredentials } from '../../core/packages/cli/src/attach-broker.ts';
import { readRunFile, runFilePath, workspaceHash } from '../../core/packages/cli/src/runfile.ts';

/** Isolated packaged native controls plus a real bundled-Core fake-provider turn. */
export async function verifyAutoRouting({ workbench, workspace, dataDir, check, waitFor, runCommand, mouseClick, modelCalls }) {
  const run = readRunFile(runFilePath(dataDir, workspaceHash(workspace)));
  if (!run) throw new Error('Packaged routing has no owning Core.');
  const attached = await requestAttachCredentials({ dataDir, run });
  const client = createClient({ baseUrl: `http://127.0.0.1:${attached.run.port}`, token: attached.token });
  const call = async (route, input = {}) => { const result = await client.call(route, input); if (!result.ok) throw new Error(result.error.message); return result.value; };
  const original = RoutingReport.parse(await call('getRouting')), before = modelCalls();
  try {
    check(!original.effective.auto, 'packaged auto routing starts off');
    await runCommand(workbench, 'Mermaide: Configure Auto Routing…');
    const choice = `([...document.querySelectorAll('.quick-input-widget .monaco-list-row')].find(row=>row.getAttribute('aria-label')?.startsWith('Auto Routing,')))`;
    if (!await waitFor(() => workbench.evaluate(`Boolean(${choice})`), 10000) || !await mouseClick(workbench, choice)) throw new Error('Packaged Auto Routing choice is absent.');
    const notice = await waitFor(() => workbench.evaluate("Boolean([...document.querySelectorAll('.dialog-message-text')].find(node=>node.textContent.includes('Sampling can add paid review-role calls')))"), 10000);
    check(Boolean(notice), 'packaged auto opt-in discloses paid review sampling');
    const enable = `([...document.querySelectorAll('.monaco-dialog-box .monaco-button')].find(node=>node.textContent.trim()==='Enable'))`;
    if (!notice || !await mouseClick(workbench, enable)) throw new Error('Packaged routing enable confirmation is absent.');
    check(Boolean(await waitFor(async () => RoutingReport.parse(await call('getRouting')).user.auto, 10000)), 'packaged native settings save the explicit user opt-in');
    check(modelCalls() === before, 'packaged routing settings make zero provider calls');
    const session = Session.parse(await call('createSession', { body: { title: 'Packaged auto routing', mode: 'autopilot' } }));
    const turn = Turn.parse(await call('createTurn', { params: { id: session.id }, body: { prompt: 'Explain this fixture briefly without editing files.' } }));
    check(Boolean(await waitFor(async () => (await call('getTurn', { params: { id: turn.id } })).state === 'completed', 30000)), 'packaged auto-routed fake-provider turn completes');
    const completed = await call('getTurn', { params: { id: turn.id } });
    check(completed.routing?.some(decision => decision.taskClass === 'default:vibe:M' && decision.model === 'fake/model-1'), 'packaged routing exposes actual model and task-class evidence');
    await runCommand(workbench, 'Mermaide: Show Router Scorecard');
    const editor = 'document.querySelector(\'.part.editor .monaco-editor[data-uri^="mermaide-routing:"]\')';
    const viewState = () => workbench.evaluate(`(() => {
      const editor = ${editor};
      const input = editor?.querySelector(".native-edit-context, textarea.inputarea");
      return {
        document: Boolean(editor),
        title: Boolean(editor?.textContent.replaceAll(String.fromCharCode(160), " ").includes("Router Scorecard")),
        readOnly: input?.getAttribute("aria-autocomplete") === "none" || input?.getAttribute("aria-readonly") === "true",
      };
    })()`);
    const opened = await waitFor(async () => {
      const state = await viewState();
      return state?.title && state.readOnly;
    }, 10000);
    const row = () => workbench.evaluate(`(${editor})?.querySelector(".view-lines")?.textContent
      .replaceAll(String.fromCharCode(160), " ").includes("fake/model-1 · default:vibe:M")`);
    let found = opened && await row();
    if (opened && !found) {
      // Monaco renders only the visible lines, so use native Find to reveal off-screen evidence.
      await runCommand(workbench, 'Find');
      const search = await waitFor(() => workbench.evaluate(`(() => {
        const input = (${editor})?.querySelector(".find-widget.visible .find-part textarea");
        if (!input) return false;
        input.focus();
        input.select();
        return document.activeElement === input;
      })()`), 5000);
      if (search) {
        await workbench.call('Input.insertText', { text: 'default:vibe:M' });
        found = await waitFor(row, 10000);
      }
      for (const type of ['keyDown', 'keyUp']) await workbench.call('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    }
    if (!found) {
      const report = RoutingReport.parse(await call('getRouting'));
      const measured = report.rows.some(item => item.model === 'fake/model-1' && item.taskClass === 'default:vibe:M');
      console.log(`[scorecard-smoke] ${JSON.stringify({ ...(await viewState()), measured, rowVisible: Boolean(await row()) })}`);
    }
    check(Boolean(found), 'packaged native scorecard displays measured evidence read-only');
    check(modelCalls() === before + 1, 'packaged scorecard makes no extra provider or sampling calls for a turn without a diff');
  } finally {
    const current = RoutingReport.parse(await call('getRouting'));
    await call('putRouting', { body: { revision: current.revision, settings: original.user } });
  }
}
