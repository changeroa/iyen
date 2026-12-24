export class AdmissionError extends Error {
  constructor(code: string, reason: string, evidence?: unknown);
  readonly code: string;
  readonly evidence?: unknown;
}
export type WorkerProbes = {
  readChart(machine: string, chart: string): Promise<unknown>;
  countSessions(machine: string): Promise<number>;
  clock?: () => number;
};
export function admitWorker(
  request: { task: string; machine: string; agent: string }, policy: unknown, probes: WorkerProbes,
): Promise<unknown>;
