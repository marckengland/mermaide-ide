import { Catalog } from '@mermaide/catalog';
import { Keychain } from '@mermaide/keychain';
import { expect,it } from 'vitest';
import type { Egress } from '@mermaide/egress';
import { memoryBackend } from '../../keychain/test/support/memory.ts';
import { ProviderFactory } from '../src/factory.ts';
it('can refresh a separately authorized billing account without an inference credential and invalidates it when that key changes',async()=>{
 const catalog=new Catalog({bundled:{version:1,providers:{openrouter:{sdk:'openrouter',api:'https://openrouter.ai/api/v1'}},models:{'openrouter/model':{}}}}),keychain=new Keychain({backend:memoryBackend()}),factory=new ProviderFactory({catalog,keychain,egress:{} as Egress,env:{}});
 await keychain.set('billing:credits','management-canary');const account=await factory.account('openrouter','billing:credits');expect(account).toMatchObject({baseURL:'https://openrouter.ai/api/v1',apiKey:'management-canary'});expect((await factory.client('openrouter/model')).ok).toBe(false);
 await keychain.set('billing:credits','changed-management-canary');expect((await factory.account('openrouter','billing:credits')).identity).not.toBe(account.identity);
});
