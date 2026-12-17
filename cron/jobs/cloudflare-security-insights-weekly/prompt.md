Cloudflare Security Insights 주간 점검을 수행한다.

1. Cloudflare API로 Security Insights를 조회한다. 인증: 이메일 `/Users/iyen/.config/secrets/cloudflare-email`, Global API Key `/Users/iyen/.config/secrets/cloudflare-api-key` (헤더 `X-Auth-Email: $(cat ...)`, `X-Auth-Key: $(cat ...)`로 바로 넘기고 값은 출력하지 않는다). 계정 목록 `GET https://api.cloudflare.com/client/v4/accounts` → 각 계정 `GET /accounts/{account_id}/security-center/insights?dismissed=false&per_page=100` (필요하면 zone 단위 `/zones/{zone_id}/security-center/insights`). 원본 응답은 `/Users/iyen/.dori/cron/reports/cloudflare-security-insights/raw-YYYY-MM-DD.json`에 저장한다.
2. 새로운 Critical/Moderate 이슈가 있으면 안전한 범위에서 즉시 수정한다(설정 변경 전 현재 값을 기록하고, 변경 후 다시 조회해 확인).
3. 수정 불가능한 이슈는 dismiss 처리하되 사유를 기록한다. 판단이 갈리거나 서비스 영향이 큰 변경은 하지 말고 이유와 함께 보고한다.
4. 결과를 `/Users/iyen/.dori/cron/reports/cloudflare-security-insights/YYYY-MM-DD.md`에 기록한다. 지난 점검 기록(같은 폴더의 지난 점검 기록)과 비교해 '새 이슈'를 판단한다.
5. 마지막 답변은 슬랙 #당직실에 올라갈 짧은 한국어 보고다: 새 이슈 유무, 수정한 것, dismiss한 것과 사유, 남은 것. 새 이슈가 없으면 '새 이슈 없음'과 확인 범위를 짧게 쓴다.
API 인증 실패·조회 실패면 첫 줄 JOB_FAILED.
