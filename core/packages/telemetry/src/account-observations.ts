import { AccountIdentity, RateObservation, BalanceObservation, BillingConfiguration, PutBillingConfiguration } from "@mermaide/protocol";
import { migrate, openDatabase, type Db } from "@mermaide/storage";
import { telemetryMigrations } from "./migrations.ts";
import { otlpSnapshot } from "./otlp.ts";
import { rateLimited } from "./provider-accounts.ts";

export function openAccountStore(path: string) {
  const db = openDatabase(path);
  try { migrate(db, telemetryMigrations); return createAccountStore(db); }
  catch (error) { db.close(); throw error; }
}
export function createAccountStore(db: Db) {
  const read = (model: string, identity: AccountIdentity) => {
    AccountIdentity.parse(identity);
    const rows = db.prepare("SELECT data FROM provider_rate_observation WHERE provider_identity=? ORDER BY observed_ms DESC LIMIT 4096").all(identity.providerIdentity) as { data: string }[];
    let projectSeen = false;
    return rows.flatMap(row => {
      const parsed = RateObservation.safeParse(JSON.parse(row.data)); if (!parsed.success) return [];
      const value = parsed.data;
      const project = value.windows.filter(window => window.kind === "project-tokens");
      const shared = !projectSeen ? project : [];
      if (project.length) projectSeen = true;
      return [...shared, ...value.windows.filter(window => window.kind !== "project-tokens" && value.model === model && value.modelIdentity === identity.modelIdentity)];
    });
  };
  return {
    configuration(hash: string): BillingConfiguration {
      const row = db.prepare("SELECT data FROM billing_configuration WHERE workspace_hash=?").get(hash) as {data:string}|undefined;
      return row ? BillingConfiguration.parse(JSON.parse(row.data)) : { revision:0, balances:[], otlp:{enabled:false,endpoint:null,credentialRef:null,intervalSeconds:300} };
    },
    configure(hash: string, raw: PutBillingConfiguration): BillingConfiguration {
      const input=PutBillingConfiguration.parse(raw);
      return db.transaction(()=>{
        const current=this.configuration(hash);
        if(current.revision!==input.expectedRevision) throw Object.assign(new Error("Billing settings changed; reload before saving."),{code:"conflict"});
        const value=BillingConfiguration.parse({revision:current.revision+1,balances:input.balances,otlp:input.otlp});
        db.prepare("INSERT INTO billing_configuration VALUES(?,?,?) ON CONFLICT(workspace_hash) DO UPDATE SET revision=excluded.revision,data=excluded.data").run(hash,value.revision,JSON.stringify(value));
        return value;
      }).immediate();
    },
    recordBalance(provider: string, identity: string, raw: BalanceObservation): void {
      const value=BalanceObservation.parse(raw);
      db.prepare("INSERT INTO provider_balance_observation VALUES(?,?,?,?) ON CONFLICT(provider,identity) DO UPDATE SET observed_ms=excluded.observed_ms,data=excluded.data WHERE excluded.observed_ms>=provider_balance_observation.observed_ms").run(provider,identity,Date.parse(value.observedAt),JSON.stringify(value));
      db.prepare("DELETE FROM provider_balance_observation WHERE rowid IN (SELECT rowid FROM provider_balance_observation ORDER BY observed_ms DESC,rowid DESC LIMIT -1 OFFSET 1000)").run();
    },
    balance(provider: string, identity: string): BalanceObservation|null {
      const row=db.prepare("SELECT data FROM provider_balance_observation WHERE provider=? AND identity=?").get(provider,identity) as {data:string}|undefined;
      return row ? BalanceObservation.parse(JSON.parse(row.data)) : null;
    },
    metrics(hash: string, at: number) { return otlpSnapshot(db, hash, at); },
    recordRate(raw: RateObservation): void {
      const value = RateObservation.parse(raw), observed = Date.parse(value.observedAt);
      if (value.windows.some(window => window.remaining > window.limit || window.observedAt !== value.observedAt || Date.parse(window.expiresAt) <= observed || Date.parse(window.resetAt) < Date.parse(window.expiresAt))) throw new Error("Invalid rate-window observation.");
      db.transaction(() => {
        db.prepare("INSERT INTO provider_rate_observation VALUES(?,?,?,?,?) ON CONFLICT(model,provider_identity,model_identity) DO UPDATE SET observed_ms=excluded.observed_ms,data=excluded.data WHERE excluded.observed_ms>=provider_rate_observation.observed_ms").run(value.model, value.providerIdentity, value.modelIdentity, observed, JSON.stringify(value));
        db.prepare("DELETE FROM provider_rate_observation WHERE rowid IN (SELECT rowid FROM provider_rate_observation ORDER BY observed_ms DESC,rowid DESC LIMIT -1 OFFSET 4096)").run();
      }).immediate();
    },
    windows: read,
    low(model: string, identity: AccountIdentity | undefined, at: number): boolean { return identity ? rateLimited(read(model, identity), at) : false; },
    close(): void { db.close(); },
  };
}
