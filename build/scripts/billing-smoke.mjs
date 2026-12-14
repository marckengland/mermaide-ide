import { createServer } from 'node:http';
import { BillingConfiguration, BillingImports, createClient } from '@mermaide/protocol';
import { requestAttachCredentials } from '../../core/packages/cli/src/attach-broker.ts';
import { readRunFile, runFilePath, workspaceHash } from '../../core/packages/cli/src/runfile.ts';

/** Packaged Usage workflow, fake invoice and local collector. Never a paid provider request. */
export async function verifyBilling({workbench,workspace,dataDir,check,waitFor,runCommand,connectWebview,modelCalls}) {
 const run=readRunFile(runFilePath(dataDir,workspaceHash(workspace)));if(!run)throw Error('Billing smoke has no owning Core.');
 const attached=await requestAttachCredentials({dataDir,run}),client=createClient({baseUrl:`http://127.0.0.1:${attached.run.port}`,token:attached.token});
 const call=async(route,request={})=>{const result=await client.call(route,request);if(!result.ok)throw Error(result.error.message);return result.value;};
 const original=BillingConfiguration.parse(await call('getBillingConfiguration')),before=modelCalls(),payloads=[];
 const server=createServer(async(req,res)=>{let text='';for await(const chunk of req)text+=String(chunk);payloads.push(JSON.parse(text));res.setHeader('content-type','application/json');res.end('{}');});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();if(!address||typeof address==='string')throw Error('No collector port.');let panel;
 const input=label=>`document.getElementById([...document.querySelectorAll('label')].find(n=>n.textContent.trim()===${JSON.stringify(label)})?.htmlFor)`;
 const button=label=>`[...document.querySelectorAll('button')].find(n=>n.textContent.trim()===${JSON.stringify(label)})`;
 const fill=async(label,value)=>panel.evaluate(`(()=>{const node=${input(label)};if(!node)throw Error('Missing labelled input');Object.getOwnPropertyDescriptor(node.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(node,${JSON.stringify(value)});node.dispatchEvent(new Event('input',{bubbles:true}));})()`);
 try {
  check(!original.otlp.enabled,'packaged billing starts with metrics disabled');
  await runCommand(workbench,'Mermaide: Open Usage');panel=await waitFor(()=>connectWebview(workbench.port,'Mermaide Usage'),30000);if(!panel)throw Error('Billing Usage panel absent.');
  await panel.evaluate("[...document.querySelectorAll('summary')].find(n=>n.textContent.trim()==='Billing, balances and metrics').click()");
  if(!await waitFor(()=>panel.evaluate(`Boolean(${button('Save billing settings')}&&!${button('Save billing settings')}.disabled)`),15000))throw Error('Billing controls did not finish loading.');
  await fill('Billing provider ID','fake');await fill('From UTC date (inclusive)','2099-01-01');await fill('To UTC date (exclusive)','2099-01-02');
  await fill('CSV contents','Date,Model,Cost,Currency,Private\n2099-01-01,model-1,1,USD,billing-private-canary\n');
  await panel.evaluate(`${button('Preview comparison')}.click()`);
  check(Boolean(await waitFor(()=>panel.evaluate(`Boolean(${button('Confirm reconciliation import')})`),10000)),'packaged import shows review before confirmation');
  check(Boolean(await panel.evaluate("document.body.textContent.includes('Difference above 2%')")),'packaged comparison flags the fake bill difference above 2%');
  await panel.evaluate(`${button('Confirm reconciliation import')}.click()`);
  check(Boolean(await waitFor(()=>panel.evaluate("[...document.querySelectorAll('[role=status]')].some(n=>n.textContent.includes('Reconciliation receipt saved'))"),10000)),'packaged confirmation saves an immutable receipt');
  const history=BillingImports.parse(await call('listBillingImports'));check(history.imports.some(value=>value.provider==='fake'&&value.from==='2099-01-01'&&value.rows[0]?.status==='difference'),'packaged receipt matches the reviewed provider and period');
  await fill('OTLP HTTP/JSON endpoint',`http://127.0.0.1:${address.port}/v1/metrics`);
  await panel.evaluate("[...document.querySelectorAll('label')].find(n=>n.textContent.includes('I approve sending workspace metrics to this collector')).querySelector('input').click()");
  await panel.evaluate(`${button('Save billing settings')}.click()`);
  check(Boolean(await waitFor(async()=>BillingConfiguration.parse(await call('getBillingConfiguration')).otlp.enabled,10000)),'packaged collector requires saved explicit consent');
  if(!await waitFor(()=>panel.evaluate(`Boolean(${button('Export metrics now')}&&!${button('Export metrics now')}.disabled)`),10000))throw Error('Export action stayed disabled.');
  await panel.evaluate(`${button('Export metrics now')}.click()`);
  check(Boolean(await waitFor(()=>panel.evaluate("[...document.querySelectorAll('[role=status]')].some(n=>n.textContent.includes('Exported metrics for'))"),10000))&&payloads.length===1,'packaged metrics reach the local collector once');
  check(!/billing-private-canary|session_id|turn_id|raw_usage/.test(JSON.stringify(payloads)),'packaged metrics exclude raw imports and private call records');
  check(modelCalls()===before,'packaged reconciliation and metrics make zero provider requests');
 }finally{
  const current=BillingConfiguration.parse(await call('getBillingConfiguration'));await call('putBillingConfiguration',{body:{expectedRevision:current.revision,balances:original.balances,otlp:original.otlp}});
  panel?.close();await new Promise(resolve=>server.close(resolve));
 }
}
