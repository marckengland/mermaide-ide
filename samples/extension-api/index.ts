import { requireApi } from '@mermaide/extension-api';
export function activate(exports: unknown) {
  const api = requireApi(exports);
  return [
    api.registerChatReference('sample.notes', { label:'Notes query', resolve:async query=>({label:'Notes',text:query,paths:[]}) }),
    api.registerSlashCommand('sample.hello', { description:'Say hello locally', run:async args=>'Hello '+args }),
    api.registerBoardSource('sample.tasks', { label:'Sample tasks', items:async()=>[{id:'one',title:'Read the guide',status:'queued'}] }),
    api.registerView('sample.status', { title:'Sample status', render:async()=>`${(await api.sessions.list()).length} sessions` }),
    api.onSessionEvent(event=>{ if(event.type==='session.created') void api.usage.read().catch(()=>{}); }),
  ];
}
