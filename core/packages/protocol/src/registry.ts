import { z } from "zod";
const registryName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,127}$/i);
export const OpenVsxParams = z.object({ namespace: registryName }).strict();
export const OpenVsxQuery = z.object({ extension: registryName.optional() }).strict();
export const OpenVsxMetadata = z.record(z.string(), z.unknown()).meta({ id: "OpenVsxMetadata" });
