// No provider error text, payload, headers or credential identifiers may leave the running process.
import { recognizeFailure } from '../../cron/lib/model-selection.mjs';

export const kinds = new Set(['auth', 'text_quota', 'image_quota', 'startup', 'model_mismatch', 'observer_unavailable']);
const atom = (value, fallback = '확인 불가') => typeof value === 'string' && /^[a-zA-Z0-9_./:@-]{1,200}$/.test(value) ? value : fallback;
const time = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
export function failureKind(text) {
  if (/image|이미지/i.test(text) && /quota|limit|exhaust|한도|429/i.test(text)) return 'image_quota';
  const { cause } = recognizeFailure(text);
  if (cause === 'authentication_failed' || /invalid_grant|not logged in|login expired|OAuth login unavailable/i.test(text)) return 'auth';
  if (['usage_exhausted', 'rate_limited'].includes(cause)) return 'text_quota';
  return 'startup';
}
export function safeEvent(input) {
  if (!/^[a-f0-9-]{36}$/.test(input.runId ?? '') || !Number.isSafeInteger(input.sequence) || input.sequence < 1) throw new Error('invalid run identity');
  if (!['started', 'response', 'failure', 'resuming', 'resumed', 'finished'].includes(input.type)) throw new Error('invalid event type');
  if (input.type === 'failure' && !kinds.has(input.errorKind)) throw new Error('invalid failure kind');
  const observedAt = time(input.observedAt);
  if (!observedAt) throw new Error('invalid observation time');
  return {
    runId: input.runId, sequence: input.sequence, type: input.type, observedAt,
    device: atom(input.device), scope: atom(input.scope), sessionId: atom(input.sessionId), account: atom(input.account),
    specifiedModel: atom(input.specifiedModel), selectedModel: atom(input.selectedModel), actualModel: atom(input.actualModel),
    actualModelSource: input.actualModelSource === 'provider_stream_event' ? 'provider_stream_event' : '확인 불가',
    errorKind: kinds.has(input.errorKind) ? input.errorKind : null,
    quotaKind: input.errorKind === 'image_quota' ? 'image' : input.errorKind === 'text_quota' ? 'text' : null,
    resetAt: time(input.resetAt), responseAt: time(input.responseAt), resumedAt: time(input.resumedAt),
    resume: ['미재개', '확인 필요', '재개 중', '재개'].includes(input.resume) ? input.resume : '미재개',
    // A flag only: never persist tool arguments or results.
    uncertainEffects: input.uncertainEffects === true,
    resumeReason: input.resumeReason === 'allowed_model_unavailable' ? 'allowed_model_unavailable' : null,
  };
}
export function sameAccount(events, event) {
  if (event.account === '확인 불가') return [];
  const latest = new Map();
  for (const other of events) if (!latest.has(other.runId) || latest.get(other.runId).sequence < other.sequence) latest.set(other.runId, other);
  return [...latest.values()].filter((other) => other.account === event.account && other.runId !== event.runId && other.type !== 'finished')
    .map(({ runId, device, scope, errorKind }) => ({ runId, device, scope, failed: errorKind !== null && errorKind !== 'observer_unavailable', errorKind }));
}
export function notification(event, affected = []) {
  const title = event.errorKind === 'observer_unavailable'
    ? '[구독 관찰 안 됨] 실행은 계속할 수 있으나 시작·실제 모델 확인 불가'
    : `[구독 실행 오류] ${event.errorKind}`;
  return `${title}\n기기 ${event.device} / 실행 ${event.runId} / 세션 ${event.sessionId}\n` +
    `계정 ${event.account} / 범위 ${event.scope}\n지정 ${event.specifiedModel} / 선택 ${event.selectedModel}\n` +
    `실제 ${event.actualModel} (출처 ${event.actualModelSource})\n한도 ${event.quotaKind ?? '해당 없음'} / 복구 예정 ${event.resetAt ?? '확인 불가'}\n` +
    `재개 ${event.resume} / 재개 불가 사유 ${event.resumeReason ?? '해당 없음'} / 실제 재개 ${event.resumedAt ?? '미재개'} / 외부 효과 ${event.uncertainEffects ? '확인 필요' : '진행 기록 확인 후 재개'}\n` +
    `같은 계정 실행(개별 실패와 구분): ${JSON.stringify(affected)}\n` +
    (event.errorKind === 'observer_unavailable'
      ? '관찰기 설치·로드를 확인하세요. 작업은 실행 중일 수 있으므로 확인 없이 다시 실행하지 마세요.'
      : '대화형 재개: /subscription-resume PROVIDER/MODEL [--effects-checked]. 원격 hc에서는 hc send 대신 hc keys로 문자 입력 후 Enter를 보내세요(README 참고).');
}
