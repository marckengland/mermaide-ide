import {createHash} from 'node:crypto';
import {posix} from 'node:path';
import {z} from 'zod';
import {PROTOCOL_VERSION,RunFile} from '@mermaide/protocol';
const remotePath=z.string().min(1).max(4096).refine(value=>value.startsWith('/')&&!/[\x00-\x1f\x7f]/.test(value)&&!value.split('/').includes('..'),'Use an absolute remote path without control characters or parent traversal.');
export const RemoteTarget=z.object({host:z.string().min(1).max(255).regex(/^[A-Za-z0-9][A-Za-z0-9._@:-]*$/),workspace:remotePath,core:remotePath,dataDir:remotePath.optional(),server:remotePath.optional(),commit:z.string().regex(/^[a-f0-9]{40}$/).optional(),buildId:z.string().regex(/^[a-f0-9]{64}$/).optional(),sshConfig:z.string().min(1).max(4096).refine(value=>value.startsWith('/')&&!/[\x00-\x1f\x7f]/.test(value)).optional()}).strict().refine(value=>Boolean(value.server)===Boolean(value.commit)&&Boolean(value.server)===Boolean(value.buildId),"Remote editor hosts require an exact build commit.");
export type RemoteTarget=z.infer<typeof RemoteTarget>;
export const RemoteHandshake=z.object({nonce:z.string().regex(/^[a-f0-9]{64}$/),requestedWorkspace:remotePath,run:RunFile.extend({owner:z.literal('daemon')}),token:z.string().regex(/^[A-Za-z0-9_-]{43,}$/).max(256),server:z.object({pid:z.number().int().positive(),port:z.number().int().min(1).max(65535),token:z.string().regex(/^[a-f0-9]{64}$/),commit:z.string().regex(/^[a-f0-9]{40}$/),buildId:z.string().regex(/^[a-f0-9]{64}$/)}).strict().optional()}).strict();
export type RemoteHandshake=z.infer<typeof RemoteHandshake>;
export function quoteRemote(value:string):string{return "'"+value.replaceAll("'","'\\''")+"'";}
export function remoteCommand(input:RemoteTarget):string{const target=RemoteTarget.parse(input),args=[posix.join(target.core,'node'),posix.join(target.core,'mermaide.mjs'),'daemon','remote-attach','--workspace',target.workspace,...(target.dataDir?['--data-dir',target.dataDir]:[]),...(target.server?['--server-root',target.server,'--commit',target.commit!,'--build-id',target.buildId!]:[])];return args.map(quoteRemote).join(' ');}
export function parseRemoteHandshake(text:string,nonce:string,input:RemoteTarget):RemoteHandshake{
 try{if(Buffer.byteLength(text)>65536)throw Error();const value=RemoteHandshake.parse(JSON.parse(text)),target=RemoteTarget.parse(input);if(value.nonce!==nonce||value.requestedWorkspace!==target.workspace||value.run.protocol!==PROTOCOL_VERSION||createHash('sha256').update(value.token).digest('hex')!==value.run.tokenSha256||Boolean(value.server)!==Boolean(target.server)||value.server&&(value.server.commit!==target.commit||value.server.buildId!==target.buildId))throw Error();return value;}catch{throw Error('Remote daemon returned an invalid or incompatible identity.');}
}
