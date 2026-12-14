import { importData } from "../../src/lifecycle/restore.ts";
const [dataDir, configDir, archive, approvalHash] = process.argv.slice(2);
await importData({ dataDir, configDir }, archive, { approvalHash, overwrite: true, onProgress: progress => { if (progress.phase === "installing" && progress.files === 1) process.exit(19); } });
