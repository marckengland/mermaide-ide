import { z } from "zod";

export const ProcessId = z.string().min(1).max(100).regex(/^proc_[a-f0-9-]+$/);
export const ProcessInfo = z.object({
  id: ProcessId, sessionId: z.string().min(1).max(256), command: z.string().max(20_000), cwd: z.string().max(4096), pid: z.number().int().positive(),
  state: z.enum(["running", "exited", "stopped", "timed_out", "failed"]), startedAt: z.string().datetime(), endedAt: z.string().datetime().nullable(),
  exitCode: z.number().int().nullable(), signal: z.number().int().nullable(), keep: z.boolean(), ports: z.array(z.number().int().min(1).max(65535)).max(1000), outputTail: z.string().max(20_000),
}).strict();
export type ProcessInfo = z.infer<typeof ProcessInfo>;
export const ProcessList = z.object({ processes: z.array(ProcessInfo).max(1000) }).strict().meta({ id: "ProcessList" });
export type ProcessList = z.infer<typeof ProcessList>;
export const ProcessOutput = z.object({ process: ProcessInfo, output: z.string().max(100_000), truncated: z.boolean() }).strict().meta({ id: "ProcessOutput" });
export type ProcessOutput = z.infer<typeof ProcessOutput>;
export const ProcessParams = z.object({ id: ProcessId }).strict();
export const KeepProcess = z.object({ keep: z.boolean() }).strict().meta({ id: "KeepProcess" });
export interface ProcessesPort {
  list(): Promise<readonly ProcessInfo[]>;
  output(id: string): ProcessOutput;
  stop(id: string): Promise<ProcessInfo>;
  setKeep(id: string, keep: boolean): ProcessInfo;
}
