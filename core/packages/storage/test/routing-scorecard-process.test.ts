import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { SessionId, TurnId } from '@mermaide/protocol';
import { coreMigrations, migrate, openDatabase } from '../src/index.ts';
import { createRoutingScorecardStore } from '../src/routing-scorecard.ts';

it('allows only one review claim across independent processes sharing the workspace database', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mermaide-scorecard-process-')), file = join(directory, 'core.db'), db = openDatabase(file);
  try {
    migrate(db);
    const at = '2026-11-05T00:00:00.000Z', sessionId = SessionId.parse('ses_00000000000000000000000001'), turnId = TurnId.parse('trn_00000000000000000000000001');
    db.prepare("INSERT INTO sessions (id,title,type,mode,status,created_at,updated_at) VALUES (?, 'Task', 'vibe', 'autopilot', 'idle', ?, ?)").run(sessionId, at, at);
    db.prepare("INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 1, 'completed', 'Fixture', 'one', ?, ?)").run(turnId, sessionId, at, at);
    const store = createRoutingScorecardStore(db);
    store.observe({ id: 'shared', sessionId, turnId, model: 'test/cheap', taskClass: 'backend:task:S', sampled: true, at });
    const source = `import {openDatabase} from ${JSON.stringify(new URL('../src/database.ts', import.meta.url).href)};import {createRoutingScorecardStore} from ${JSON.stringify(new URL('../src/routing-scorecard.ts', import.meta.url).href)};const db=openDatabase(process.argv[1]);try{const store=createRoutingScorecardStore(db),claim=store.claimReview('shared',{reviewer:'test/strong',contextHash:'a'.repeat(64)});if(claim)store.finishReview('shared',claim,'agreed');console.log(Boolean(claim));}finally{db.close();}`;
    const results = await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', source, file], { cwd: fileURLToPath(new URL('../../../..', import.meta.url)), timeout: 10_000 })));
    expect(results.filter(result => result.stdout.trim() === 'true')).toHaveLength(1);
    expect(results.filter(result => result.stdout.trim() === 'false')).toHaveLength(3);
    expect(store.counts('backend:task:S')[0]).toMatchObject({ attempts: 1, samples: 1, agreements: 1 });
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

it('backs up migration14 data before adding the metadata-only scorecard schema', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mermaide-scorecard-migrate-')), file = join(directory, 'core.db'), db = openDatabase(file);
  try {
    migrate(db, coreMigrations.filter(migration => migration.version <= 14));
    db.prepare("INSERT INTO sessions(id,title,type,mode,status,created_at,updated_at) VALUES('retained','Retained','vibe','autopilot','idle','2026-11-05','2026-11-05')").run();
    const report = migrate(db, coreMigrations.filter(migration => migration.version <= 15));
    expect(report.applied).toEqual([15]); expect(report.backup).toBe(file + '.bak-14');
    expect(db.prepare('SELECT title FROM sessions WHERE id=?').get('retained')).toEqual({ title: 'Retained' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM routing_observations').get()).toEqual({ n: 0 });
    const backup = openDatabase(report.backup!);
    try { expect(backup.prepare("SELECT name FROM sqlite_master WHERE name='routing_observations'").get()).toBeUndefined(); expect(backup.prepare('SELECT title FROM sessions').get()).toEqual({ title: 'Retained' }); }
    finally { backup.close(); }
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});
