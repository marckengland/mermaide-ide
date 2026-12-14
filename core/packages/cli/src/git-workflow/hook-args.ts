import { parseArgs } from 'node:util';
export interface HookArgs {trigger:'PreCommit'|'PostCommit';workspace?:string;dataDir?:string;}
export function parseGitHookArgs(argv:readonly string[]):HookArgs {
 const [trigger,...args]=argv;if(trigger!=='PreCommit'&&trigger!=='PostCommit')throw Error('hook-run requires PreCommit or PostCommit.');
 const {values}=parseArgs({args,options:{workspace:{type:'string'},'data-dir':{type:'string'}},allowPositionals:false,strict:true});
 if([values.workspace,values['data-dir']].some(value=>value!==undefined&&(!value||/[\x00-\x1f\x7f]/.test(value))))throw Error('Invalid Git hook paths.');
 return {trigger,...(values.workspace?{workspace:values.workspace}:{}),...(values['data-dir']?{dataDir:values['data-dir']}:{})};
}
