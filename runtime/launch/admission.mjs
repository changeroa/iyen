export class AdmissionError extends Error {
  constructor(code, reason, evidence) {
    super(reason);
    this.code = code;
    this.evidence = evidence;
  }
}

const own = (object, key) => object && Object.hasOwn(object, key) ? object[key] : undefined;
const nonNegative = value => Number.isFinite(value) && value >= 0;

function checkPolicy(policy, { task, machine, agent }) {
  if (policy?.version !== 1 || !policy.tasks || !policy.machines) {
    throw new AdmissionError('POLICY_UNAVAILABLE', 'Missing or unsupported spawn policy');
  }
  const permitted = own(own(policy.tasks, task), machine);
  if (!Array.isArray(permitted) || !permitted.includes(agent)) {
    throw new AdmissionError('POLICY_DENIED', 'The policy does not allow this task, machine and agent combination');
  }
  const limits = own(policy.machines, machine);
  const { minMemoryBytes, minDiskBytes, maxLoad1, maxSessions, memoryMetric, diskChart, rule } = limits ?? {};
  if (![minMemoryBytes, minDiskBytes, maxLoad1].every(nonNegative) ||
      !Number.isSafeInteger(maxSessions) || maxSessions < 1 ||
      !['linux-available', 'macos-free'].includes(memoryMetric) ||
      typeof diskChart !== 'string' || !diskChart.startsWith('disk_space.')) {
    throw new AdmissionError('POLICY_UNAVAILABLE', 'Missing or invalid resource criteria for the target machine');
  }
  // `rule` is the policy table row the generated agent-team policy cites, kept in the evidence.
  return { minMemoryBytes, minDiskBytes, maxLoad1, maxSessions, memoryMetric, diskChart, ...(rule ? { rule } : {}) };
}

// A chart's latest row is up to one update interval old (125 s for a slow disk chart), plus a margin for its collection.
const MIN_AGE_LIMIT = 60;
const AGE_MARGIN = 30;
const MAX_AGE_LIMIT = 300;

// The latest fresh row, as the sum of the given dimensions. `payload` is Netdata's jsonwrap form.
function sample(payload, dimensions, now) {
  const { update_every: interval, result } = payload ?? {};
  if (!Number.isSafeInteger(interval) || interval < 1) throw new Error('No Netdata update interval');
  const maxAge = Math.min(Math.max(interval + AGE_MARGIN, MIN_AGE_LIMIT), MAX_AGE_LIMIT);
  const { labels, data } = result ?? {};
  const timeIndex = Array.isArray(labels) ? labels.indexOf('time') : -1;
  const valueIndexes = dimensions.map(dimension => Array.isArray(labels) ? labels.indexOf(dimension) : -1);
  let latest;
  if (timeIndex >= 0 && valueIndexes.every(i => i >= 0) && Array.isArray(data)) {
    for (const row of data) {
      const seconds = Array.isArray(row) ? row[timeIndex] : undefined;
      if (!Number.isSafeInteger(seconds) || seconds < now - maxAge || seconds > now + 5 ||
          !valueIndexes.every(i => nonNegative(row[i])) || (latest && seconds <= latest.seconds)) continue;
      latest = { seconds, value: valueIndexes.reduce((sum, i) => sum + row[i], 0) };
    }
  }
  if (!latest) throw new Error(`No fresh Netdata sample for ${dimensions.join('+')}`);
  return latest;
}

async function readNetdata(readChart, machine, limits, clock) {
  // macOS has no MemAvailable chart. Free pages alone stay near zero because macOS keeps RAM in use as cache, so
  // available memory is free + inactive + speculative. Netdata already subtracts speculative from free. Purgeable is
  // left out: xnu counts purgeable pages independently of the page queues, so they can also sit in inactive.
  const memory = limits.memoryMetric === 'linux-available'
    ? ['mem.available', ['avail']]
    : ['system.ram', ['free', 'inactive', 'speculative']];
  const charts = [memory, [limits.diskChart, ['avail']], ['system.load', ['load1']]];
  const readings = await Promise.all(charts.map(async ([chart, dimension]) => {
    try {
      return sample(await readChart(machine, chart), dimension, Math.floor(clock() / 1000));
    } catch {
      throw new AdmissionError('NETDATA_UNAVAILABLE', `No usable Netdata reading for ${chart}`, { machine, chart });
    }
  }));
  return {
    memoryBytes: Math.floor(readings[0].value * 2 ** 20),
    diskBytes: Math.floor(readings[1].value * 2 ** 30),
    load1: readings[2].value,
    sampledAt: Object.fromEntries(charts.map(([chart], i) => [chart, new Date(readings[i].seconds * 1000).toISOString()])),
  };
}

// The launcher must serialize admission and session creation for each target.
export async function admitWorker(request, policy, { readChart, countSessions, clock = Date.now }) {
  const limits = checkPolicy(policy, request);
  const { machine } = request;
  const metrics = await readNetdata(readChart, machine, limits, clock);
  let sessions;
  try {
    sessions = await countSessions(machine);
    if (!Number.isSafeInteger(sessions) || sessions < 0) throw new Error('Invalid session count');
  } catch {
    throw new AdmissionError('SESSION_COUNT_UNAVAILABLE', 'Could not verify the active session count', { machine });
  }
  const evidence = { machine, checkedAt: new Date(clock()).toISOString(), metrics: { ...metrics, sessions }, limits };
  const exceeded = [
    ['memory', metrics.memoryBytes < limits.minMemoryBytes],
    ['disk', metrics.diskBytes < limits.minDiskBytes],
    ['load', metrics.load1 > limits.maxLoad1],
    ['sessions', sessions >= limits.maxSessions],
  ].filter(([, failed]) => failed).map(([resource]) => resource);
  if (exceeded.length) throw new AdmissionError('RESOURCE_DENIED', `Resource limits: ${exceeded.join(', ')}`, evidence);
  return evidence;
}
