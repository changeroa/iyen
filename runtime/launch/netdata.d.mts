import type { WorkerProbes } from './admission.mjs';
export function makeResourceProbes(options: {
  hc: string;
  routes: Record<string, { hcName?: string }>;
}): WorkerProbes;
