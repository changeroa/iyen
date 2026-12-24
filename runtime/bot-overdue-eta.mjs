// 역할 봇이 글 끝에 붙이는 세션 표시 줄(agent-team #120)은 본문이 아니다.
export const withoutSessionLine = text => text.replace(/(?:^|\n)[ \t]*\[role-session [^\]\n]+\]\s*$/, '');

// 자기 착수·지연 글만 약속으로 본다. 남의 예상 시간을 인용한 글은 세지 않는다.
// 지연 알림(`지연: <이유> / 예상 N분`)은 완료가 아니라 그 글 시각부터 기한을 다시 잡는 약속이다(팀 규칙 "착수 알림과 예상 시간").
const NOTICE = /^\s*(?:<@\w+>\s*)?(착수|지연\s*:)[^\n]*예상\s*(\d+)\s*분/;

const withoutAck = text => text.replace(/[^.\n]*(접수|늦게|받았|봤어|알겠|죄송|미안)[^.\n]*/g, '');
const PAST = /[었았였됐했]어요|[었았였됐했]습니다|완료|merged/i;
// 과거형 보고가 있는지 본다. 접수·사과 문장은 빼고 센다(IYEN-64).
export const reportsPast = text => PAST.test(withoutAck(text));

// 결과 글 판정: 문장마다 "끝낸 일"과 "산출물"을 함께 본다. 진행 문장이 섞여 있어도 산출물을 전달한 문장이 하나 있으면 결과다.
const LINK = /<(https?:\/\/[^\s|>]+)(?:\|([^>]*))?>|(https?:\/\/[^\s>|]+)/g;
// 이슈·테크 스펙·CI 실행·Slack 대화 링크는 산출물이 아니라 참고 링크다. 이슈나 Linear 티켓에 남긴 댓글은 산출물이다.
const REFERENCE_LINK = /\/issues\/\d+(?!\d|#issuecomment)|\/actions\/|\/pull\/\d+\/checks|linear\.app\/(?!.*#comment-)|slack\.com\/archives\//;
const ARTIFACT_NAME = /PR(?:\s*#\d+|[을를에]|\s*(?:본문|댓글))|커밋|\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/;
// 올렸·고쳤·마쳤처럼 받침이 ㅆ인 과거형을 센다. '있'·'겠'과, 상태만 말하는 '였'·'됐'·'었'은 뺀다.
const PAST_SYLLABLE = Array.from({length: 399}, (_, i) => String.fromCharCode(0xAC00 + i * 28 + 20)).filter(c => !'있겠였됐었'.includes(c)).join('');
const FINISHED = new RegExp('(?:[' + PAST_SYLLABLE + ']|만들었|열었|줄었|넣었)(?:습니다|어요)[.!]?$');
// 끝난 말투여도 전달이 아닌 일: 확인·검토·연결·착수·재실행·요청, 하지 않은 일.
const NOT_DELIVERY = /(?:(?:확인|파악|이해|검토|대조|비교|분석|조사|점검|참고|접수|연결|시작|착수|실행|재실행|재시도|재현|요청|호출|통과|실패|발견|보류|유지|지목|일치|충족|미달|종료|못)(?:을|를)?\s*했|않았|남았|받았|봤|달랐|멈췄|옮겼|태그를 (?:올렸|만들었)|(?:못|안)\s+\S+)(?:습니다|어요)[.!]?$/;
// 문장 앞부분에서 끝낸 일: "커밋을 올렸고 CI는 대기 중입니다", "스펙을 갱신하고 PR을 연결했습니다".
const DELIVERED_CLAUSE = /(?:(?<!태그를 )올렸|합쳤|고쳤|남겼|(?:수정|제출|병합|배포|반영|구현|추가|보완|갱신|게시|공유|작성|등록|적용|기록)(?:을|를)?\s*했)(?:고|으며|지만)|(?:(?:수정|반영|구현|추가|보완|갱신|작성)(?:하고|해)|남기고)\s.*했습니다[.!]?$|합치고\s.*습니다[.!]?$/;
// 확인 결과나 못 한 사유만 PR·티켓에 적어 둔 문장은 상태 기록이지 전달이 아니다.
const STATUS_NOTE = /(?:확인 결과|다음 조치|사유)\S*\s.*(?:남겼|기록했)습니다[.!]?$|^PR #\d+에 (?:남겼|기록했)습니다[.!]?$/;
const SUBMITTING = /(?:제출|공유)합니다[.!]?$|완료(?:입니다)?[.!]?$/;
// 티켓 발행은 그 티켓 자체가 산출물이다. 테크 스펙(GitHub 이슈) 등록은 구현 전 단계라, 티켓 뒤에 다른 링크가 오면 세지 않는다.
const TICKET_ISSUED = /linear\.app\/(?!.*https?:).*(?:등록|발행|생성|갱신)했습니다[.!]?$/;
// 다른 사람이 했을 수도 있는 일이라 산출물과 같은 문장에 있을 때만 센다.
const OUTCOME = /(?:(?:병합|배포|반영|수정|게시)됐습니다|merged)[.!]?$/i;
// 검수 판정: 통과·보완 요청·보류, 또는 막을 결함이 없다는 결론.
const VERDICT = new RegExp('(?:' + [
 '(?<!야 )(?:통과|보완 요청|수정 필요|보류)입니다',
 '— (?:통과|보완 요청|수정 필요|보류)',
 '통과로 (?:판단합니다|볼 수 없습니다)',
 '(?:통과|충족)(?:으)?로 판정합니다',
 '(?:판정|검수|수용)\\S*\\s(?:.*\\s)?미확인입니다',
 '검수를 보류합니다',
 '(?:수정|보완|재검토)(?:이|가)? 필요합니다',
 '(?:검토|검수|리뷰) 결과\\S*\\s(?:.*\\s)?(?:병합|배포)\\S* 보류(?:합니다|해 주세요)',
 '(?:검토|검수|리뷰) 결과\\S*\\s(?:최종\\s|모두\\s)*통과(?:합니다|했습니다)',
 '(?:병합|검수)\\S* 보류를 유지합니다',
 '(?:판정|결론)[을를] 유지합니다',
 '(?:수용|검수|검토|리뷰|재검수|재검토|재리뷰) 기준[을를]\\s(?:.*\\s)?충족(?:합니다|했습니다|하지 (?:않습니다|못했습니다|못합니다))',
 '결함[은이]\\s.*(?:없습니다|못했습니다|않았습니다)',
].join('|') + ')[.!]?$');
// CI 통과는 상태다. 검수·리뷰·수용 기준을 통과했다는 마지막 절만 판정으로 본다.
const REVIEW_PASSED = /(?:검수|검토|리뷰|기준)(?!.*(?:CI|검사)).*통과했습니다[.!]?$/;
// 결론 뒤에 CI 상태를 덧붙인 문장: "수용 기준을 충족하며 CI도 통과했습니다".
const CONCLUDED_CLAUSE = /수용 기준[을를]\s(?:\S+\s)?충족(?:하며|했고|했으며),?\s/;
// "검토 결과"라고 적었어도 CI·테스트가 통과했다는 마지막 절은 상태이고, 최종 판정을 미룬 문장은 판정이 아니다.
const CHECK_PASSED = /(?:CI|빌드|테스트|검사|체크)(?:\s(?:실행|결과))?(?:은|는|이|가|만|도|까지)?\s(?:—\s)?(?:(?:모두|전부|\d+개)\s)*통과\S*$/;
const DEFERRED = /(?:판정|판단|결론)[은는을]\s(?:.*\s)?(?:미룹니다|미뤘습니다|미루겠습니다|보류(?:합니다|했습니다|입니다)|미확인입니다|(?:내일|나중에|추후|다음에|이후)\s.*)[.!]?$/;
// 번호를 붙인 현재 판정(IYEN-179). 서술격 판정은 번호가 같은 문장에 있어야 센다: 수용 기준의 "빈 출력은 불통과입니다"는 판정이 아니다.
const NUMBER = /#\d+|\bIYEN-\d+/;
const COPULA_VERDICT = /(?:불통과|(?<![야면] )통과)(?:예요|이에요|입니다)[.!]?$/;
// 검수한 일을 통과했다는 말만 센다. CI·잡의 통과는 검수 명사와 이어질 때만("재검수와 CI를 통과") 함께 센다.
const STATED_VERDICT = new RegExp('(?:' + [
 '(?:검수|검토|리뷰|대조|점검|회귀 검증|기준)(?:\\s\\d+개)?(?:(?:[은는을를]|도)(?:\\s모두)?|[와과]\\s(?:병합 후\\s)?(?:main\\s)?CI[를을])\\s통과(?:했어요|했습니다|했고|했으며)',
 '통과로 유지합니다',
 '통과 판정[은을]\\s(?:.*\\s)?(?:유지합니다|맞습니다)',
 '^[^—]{0,30}불통과\\s—',
].join('|') + ')');
// 번호 자체가 주어인 판정: "PR #281은 통과했어요". "PR #281의 CI는 통과했어요"처럼 CI·잡이 주어인 글은 세지 않는다.
const NUMBERED_VERDICT = /(?<!(?:CI|실행|빌드|테스트)\s)(?:#\d+|\bIYEN-\d+)(?:\([^()]*\))?(?:은|는|이|가|도)?(?:\s(?:검수|검토|리뷰|대조|수용 기준))?\s(?:(?:모두|이제|최종)\s)?(?:불통과|통과)(?:했어요|했습니다)[.!]?$/;
// 남은 검사가 있다고 적은 글은 부분 판정을 알린 중간 보고다. 지난 일("중이었어요")은 해당하지 않는다.
const ONGOING = '중(?:이에요|입니다|이고|이며|이라|[,.!]|$)';
const PENDING = new RegExp('(?:나머지|남은)[^.!?]*(?:' + ONGOING + '|남았|아직|않았|못 |예정|게요|겠습니다)'
 + '|(?:검수|검토|리뷰|대조|점검|검증|검사|확인|기준)(?:은|는|이|가|도|을|를)?\\s(?:아직\\s)?(?:(?:진행\\s)?' + ONGOING + '|(?:진행)?하고 있|아직(?:이에요|입니다)|남았|남아)');
const RERUN = /재실행|다시 실행/;
const PLAN = /(?:겠습니다|게요|예정입니다|(?:구현|수정|진행|시작|작성|검증|착수)합니다)[.!]?$/;
const QUOTED = /^(?:&gt;|참고|앞서|이전에)/;
const EXISTING = /^(?:기존|이전|지난)/;
// 상태 줄(IYEN-1 In Progress <티켓> · <산출물>)은 산출물을 붙였을 때만 제출이다. 참고 링크만 붙인 줄은 진행 상황이다.
const STATUS_LINE = /^IYEN-\d+ In (?:Progress|Review)\b/;
const SUBMITTED_STATUS = /> · <?https?:/;

function readSentence(raw) {
 const links = [...raw.matchAll(LINK)].map(m => m[1] ?? m[3]);
 const plain = raw.replace(LINK, (_, _url, label) => label ?? '').replace(/\*/g, '').replace(/^[\s\-•]+/, '').replace(/\s*\([^()]*\)(?=[.!]?\s*$)/, '').replace(/\s*:?\s*$/, '');
 const linked = links.some(url => !REFERENCE_LINK.test(url));
 // 참고 링크의 라벨에 적힌 PR 번호·SHA는 산출물 이름으로 세지 않는다.
 const named = raw.replace(LINK, (_, url, label) => label && !REFERENCE_LINK.test(url) ? label : '');
 return {raw, plain, linked, referenceOnly: links.length > 0 && !linked, artifact: linked || ARTIFACT_NAME.test(named)};
}

const delivers = ({plain}) => !STATUS_NOTE.test(plain) && ((FINISHED.test(plain) && !NOT_DELIVERY.test(plain)) || DELIVERED_CLAUSE.test(plain) || SUBMITTING.test(plain));

// "이전에 지적한 …이 해소됐으며, … 통과했습니다"의 현재 판정은 마지막 절에 있다.
function statesVerdict(sentence) {
 const plain = sentence.plain.split(/(?<=으며|지만),\s/).at(-1);
 if (QUOTED.test(plain) || DEFERRED.test(plain) || EXISTING.test(plain)) return false;
 return STATED_VERDICT.test(plain) || NUMBERED_VERDICT.test(plain) || (NUMBER.test(plain) && COPULA_VERDICT.test(plain) && !CHECK_PASSED.test(plain.replace(/(?:예요|이에요|입니다)[.!]?$/, '')));
}

// 종료 줄의 결정 부분에만 적은 판정: "결정: PR #119 기획 점검 불통과 / 할 일: …". 판정어로 절이 끝나야 하고("CI 통과 후 병합"은 계획),
// CI만의 통과는 상태다. "리뷰·CI 통과"와 "검수와 CI 통과", CI가 아닌 "기획 검사 통과"는 검수 판정으로 센다.
// 무엇을 통과해야 하는지 정한 결정("Done 조건은 사례 검증 통과")은 판정이 아니다.
const CLOSING = /^(?:<@\w+>\s*)?결정:\s*/;
const CLOSING_VERDICT = /(?<!(?:^|[^·])(?<!(?:검수|검토|리뷰|검사|점검)[와과]\s)(?:CI|빌드|테스트|체크|(?:CI|빌드|타입|린트)\s검사)(?:은|는|이|가|도)?\s(?:(?:모두|전부)\s)?)(?<![야면] |일부 |부분 )(?:불통과|통과)(?=$|\s*[.,(—]|\s\/|입니다|예요|이에요|(?:로)?\s?(?:확정|판정|유지))/;
const CONDITION = /(?:조건|요건|전제|목표)(?:은|는|이|을|으로|:)|(?:Done|병합|배포|완료|전환|승인)(?:\s?기준)?(?:은|는)\s/;
function closesWithVerdict({plain}) {
 if (!CLOSING.test(plain)) return false;
 const decision = plain.replace(CLOSING, '').split(/\s\/\s*할 일/)[0];
 return NUMBER.test(decision) && CLOSING_VERDICT.test(decision) && ![QUOTED, EXISTING, DEFERRED, PENDING, CONDITION].some(rule => rule.test(decision));
}

function isVerdict({plain}) {
 if (DEFERRED.test(plain)) return false;
 if (CONCLUDED_CLAUSE.test(plain)) return true;
 const last = plain.split(/(?<=[고며만]),\s|(?<=[했이]고|으며|지만)\s/).at(-1);
 return !CHECK_PASSED.test(last) && (VERDICT.test(plain) || REVIEW_PASSED.test(last));
}

// 본문에 담은 초안과 PR 검사 요청도 다음 담당에게 넘긴 결과다(IYEN-186). 멘션과 글 길이만으로는 세지 않는다.
const MENTION = /<@\w+>/;
const MENTIONS = /<@\w+>/g;
// 초안 안에 옮겨 적은 예문은 글쓴이의 현재 상태가 아니다.
const QUOTES = /```[\s\S]*?```|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|^(?:&gt;|>).*$/gm;
const DRAFT = '(?:초안|수정안)';
const DECLARES_DRAFT = new RegExp([
 DRAFT + '(?:입니다|이에요|예요|이고|이니)(?=[\\s.,:*_]|$)',
 DRAFT + '(?:[을를]|도)?\\s(?:[^.!?\\n]{0,30}\\s)?(?:남깁니다|남겨요|올립니다|올려요|드립니다|드려요|공유합니다|제출합니다)',
 '아래 ' + DRAFT + '(?:으?로|[을를])',
 DRAFT + '(?:은|는)? 아래',
 // 제목 줄: "*수용 기준 초안*", "IYEN-32 테크 스펙 초안:"
 '^[\\s*_#\\-]*(?:\\S+\\s){0,4}' + DRAFT + '[*_ \\t]*(?::|$)',
 '(?:이|위) 보완안을\\s[^.!?\\n]{0,30}반영',
 // "본문의 수용 기준을 아래로 바꿔 주세요"는 본문 교체용 수정안이다.
 '(?:본문|수용 기준)[^.!?\\n]{0,30}아래(?:로|처럼)\\s?(?:바꿔|교체해)\\s?주세요',
].join('|'), 'm');
// 일부만 담았거나, 쓰지 못했거나, 나중에 올리겠다는 글은 초안 제출이 아니다.
const DRAFT_PART = '(?:초안|수정안|수용 기준|범위|제외 항목|나머지)';
const DRAFT_UNFINISHED = new RegExp([
 DRAFT_PART + '(?:은|는|이|가|을|를|도)?\\s(?:아직\\s)?(?:(?:작성|정리)\\s?(?:중(?:이에요|입니다|이고|이며|이라|[,.!]|$)|하고 있)|쓰(?:는 중|고 있))',
 DRAFT + '(?:은|는|이|가|을|를)?\\s(?:[^.!?\\n]{0,30}\\s)?(?:(?:못 (?:썼|남겼|올렸|했)|(?:쓰|작성하|남기)지 못했)(?:어요|습니다)|못 씁니다|쓸 수 없(?:어요|습니다))',
 DRAFT + '(?:은|는|을|를)?\\s(?:[^.!?\\n]{0,30}\\s)?(?:올릴게요|올리겠습니다|남길게요|남기겠습니다|드릴게요|드리겠습니다|쓰겠습니다|쓸게요)',
 '(?:나머지|남은)[^.!?\\n]{0,30}(?:올릴게요|올리겠습니다|남기겠습니다)',
 '주셔야\\s[^.!?\\n]*' + DRAFT + '[^.!?\\n]*쓸 수',
].join('|'), 'm');
// 끝나지 않은 일을 말하는 끝맺음. 이어서·곧·나중에처럼 미룬다고 적은 현재형도 같다.
const UNFINISHED_END = /(?:겠습니다|게요|예정(?:입니다|이에요)|중(?:입니다|이에요)|고 있(?:습니다|어요)|아직(?:입니다|이에요)?|남았(?:습니다|어요)|남아 있(?:습니다|어요)|못\s?했(?:습니다|어요)|전(?:입니다|이에요))[.!]?$|(?:이어서|마저|곧|나중에|추후|내일|이따)\s.*(?:니다|요)[.!]?$/;
// "검사해 주시면 반영하겠습니다"처럼 상대의 다음 행동에 달린 말은 남은 작업이 아니다.
const AWAITS_READER = /주시면|통과하면|병합(?:되면|하면|해 주)/;
// "시험은 통과했고, CI는 진행 중입니다"는 마지막 절로 읽는다. CI 대기는 남은 작업이 아니다.
const unfinished = (text, subject) => text.split(/(?<=[.!?])\s+|\n+/).map(s => s.replace(/[*_\s]+$/, '').split(/(?<=[고며만]),\s/).at(-1))
 .some(s => subject.test(s) && UNFINISHED_END.test(s) && !AWAITS_READER.test(s) && !/(?:CI|체크)(?:은|는|이|가|도)\s/.test(s));
// "PR은 아직 초안입니다"는 Draft PR 상태다.
const DRAFT_STATE = /(?:PR(?:\s?#\d+)?(?:은|는|이|가|도)?(?:\s아직)?|아직|열려 있는)\s초안(?:입니다|이에요|이고|이며|이라)/g;
// 선언 문장과 상대에게 요청한 문장을 뺀 나머지가 본문이다.
const REQUEST = /(?:주세요|주시|주십시오|부탁|옮기겠습니다|바랍니다)/;
const DRAFT_BODY_MIN = 80;

function submitsDraft(text) {
 if (!MENTION.test(text)) return false;
 const own = text.replace(QUOTES, ' ').replace(LINK, (_, _url, label) => label ?? '').replace(DRAFT_STATE, ' ');
 if (!DECLARES_DRAFT.test(own) || DRAFT_UNFINISHED.test(own) || unfinished(own, new RegExp(DRAFT_PART))) return false;
 // 초안 본문의 "남겨 주세요"는 본문이고, 멘션과 함께 적은 요청만 뺀다.
 const body = text.replace(LINK, (_, _url, label) => label ?? '').split(/(?<=[.!?])\s+|\n+/)
  .filter(s => !DECLARES_DRAFT.test(s) && !(MENTION.test(s) && REQUEST.test(s))).join(' ').replace(MENTIONS, '').trim();
 return body.length >= DRAFT_BODY_MIN;
}

const PULL_LINK = /\/pull\/\d+(?!\d|\/checks)/;
const ASKS_REVIEW = /(?:검사|검수|리뷰|재검사|재검수|재검토|재리뷰)(?:해\s?주(?:세요|시기|시겠어요|십시오)|(?:[을를]|도)?\s?부탁(?:해요|합니다|드려요|드립니다))/;
const WORK_SUBJECT = /작업|수정|구현|보완|반영|추가|고치|고칠|고쳐|시험|테스트|나머지|남은|이어서|마저/;
// 남은 작업을 적었거나, 고쳐 달라는 글(남의 PR)은 착수한 일을 넘긴 것이 아니다.
const WORK = '(?:수정|구현|보완)';
const WORK_LEFT = new RegExp([
 '(?:작업|' + WORK + ')(?:은|는|이|가|을|를)?\\s?(?:아직\\s)?(?:중(?:이에요|입니다|이고|이며|이라|[,.!]|$)|하고 있)',
 '고치(?:는 중|고 있)',
 WORK + '(?:은|는|이|가)?\\s(?:[^.!?\\n]{0,20}\\s)?(?:남았|남아 있|아직|올리겠|올릴게|하겠습니다|할게요|이어서 (?:하|올))',
 '(?:(?:추가|수정|보완|반영|작성|구현|변경|제거)해|고쳐|바꿔|넣어|채워|지워|빼)\\s?주(?:세요|시)',
].join('|'), 'm');

function asksReview(text) {
 if (!MENTION.test(text) || ![...text.matchAll(LINK)].some(m => PULL_LINK.test(m[1] ?? m[3]))) return false;
 const own = text.replace(QUOTES, ' ').replace(LINK, (_, _url, label) => label ?? '');
 return ASKS_REVIEW.test(own) && !WORK_LEFT.test(own) && !unfinished(own, WORK_SUBJECT);
}

export function isResult({text = '', files = []}) {
 if (files.length) return true;
 const post = withoutSessionLine(text);
 if (submitsDraft(post) || asksReview(post)) return true;
 const sentences = post.split(/(?<=[.!?]\*{0,2})\s+|\n+/).filter(raw => raw.trim()).map(readSentence);
 const status = sentences.filter(s => STATUS_LINE.test(s.plain));
 if (status.some(s => s.linked && SUBMITTED_STATUS.test(s.raw))) return true;
 const body = sentences.filter(s => !STATUS_LINE.test(s.plain) && !QUOTED.test(s.plain));
 if (body.some(s => s.artifact && (delivers(s) || (!EXISTING.test(s.plain) && OUTCOME.test(s.plain) && !RERUN.test(s.plain))))) return true;
 if (body.some(s => TICKET_ISSUED.test(s.raw.trim()))) return true;
 // 전달 문장 바로 다음 문장에 산출물 링크만 따로 적기도 한다.
 if (body.some((s, i) => delivers(s) && body[i + 1]?.linked && !EXISTING.test(body[i + 1].plain) && !PLAN.test(body[i + 1].plain))) return true;
 if (body.some(s => s.artifact && !EXISTING.test(s.plain)) && body.some(isVerdict)) return true;
 if (sentences.some(s => NUMBER.test(s.plain)) && sentences.some(statesVerdict) && !sentences.some(s => !QUOTED.test(s.plain) && PENDING.test(s.plain))) return true;
 if (body.some(closesWithVerdict)) return true;
 if (status.length) return false;
 // 산출물 링크만 올린 글, 또는 앞으로 할 일 없이 끝낸 일만 알린 글도 결과다. 참고 링크만 붙인 완료 문장은 세지 않는다.
 if (body.length && body.every(s => s.linked && !s.plain)) return true;
 return body.some(s => delivers(s) && !s.referenceOnly) && !body.some(s => PLAN.test(s.plain));
}

// 봇별 마지막 약속. 약속 뒤에 같은 봇의 결과 글이 올라오면 답한 것으로 본다(done).
export function latestEtas(messages, since = 0) {
 const etas = {};
 for (const m of messages ?? []) {
  if (!m.user || +m.ts < since) continue;
  const notice = (m.text || '').match(NOTICE);
  if (notice) etas[m.user] = {ts: +m.ts, min: +notice[2], delayed: notice[1] !== '착수', done: false};
  else if (etas[m.user] && isResult(m)) etas[m.user].done = true;
 }
 return etas;
}

export const isPastDue = (eta, now, graceSec = 0) => !eta.done && now > eta.ts + eta.min * 60 + graceSec;

// 중복 억제는 약속 글마다 따로 해서, 지연 알림의 새 기한이 지나면 다시 알린다.
// 이전 버전은 턴 시작 시각을 키로 썼고 지연 글에는 알리지 않았다. 그 기록이 있으면 착수 기한은 이미 알린 것이다.
export function reportOverdue({role, run, eta, now, seen, say}) {
 if (!isPastDue(eta, now)) return;
 const turnKey = `O${role}${run.startedAt}`;
 const key = !eta.delayed && seen[turnKey] ? turnKey : `O${role}${eta.ts}`;
 say(key, `OVERDUE ${role} ${run.channel}/${run.thread} 예상 ${eta.min}분, 실제 ${Math.floor((now - run.startedAt / 1000) / 60)}분째`);
}
