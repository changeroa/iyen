포모당 인스타그램(@fomodang) 릴스 게시 작업이다. 매일(주말 포함) 12:00·15:00·18:00 KST 세 슬롯이 있고, 이 작업은 각 슬롯 5분 전에 한 번씩 돈다. 공식 Instagram API(Instagram Login)만 쓴다. 브라우저로 instagram.com을 조작하지 않는다.

1. 실행: `/Users/iyen/.dori/cron/bin/node /Users/iyen/.dori/cron/lib/ig-post-reel.mjs post` (한 번만 실행한다. 실패해도 다시 돌리지 않는다.)
   - 스크립트가 오늘(KST) 날짜이고 슬롯 시각(time)이 지금부터 15분 안에 시작하는 pending 큐 항목(~/.dori/state/fomodang-ig-queue.json) 중 가장 이른 하나만 골라 R2 임시 공개 URL에 올리고, REELS 컨테이너 생성 → FINISHED 대기 → media_publish → 임시 파일 삭제 → 계정 미디어 목록·permalink 확인 → 큐에 posted/permalink 기록까지 한다. 토큰은 1Password claw "Fomodang Instagram API"에서 읽고, 만료 7일 전 범위면 자동 갱신한다.
2. 출력 JSON을 읽고 판단한다.
   - `interrupted`에 항목이 있으면 게시 도중 끊긴 편이다. 이미 올라갔을 수 있어 스크립트가 다시 올리지 않는다. 아래 답변 대신 첫 줄을 `JOB_PARTIAL: 게시가 끊긴 편 확인 필요 <항목들>`로 쓰고, 다음 줄에 이번 결과를 쓴다(`skip: true`면 "이번 슬롯은 올릴 편 없음").
   - `skip: true`면 최종 답변은 정확히 `NO_REPLY`.
   - `ok: true`이고 permalink가 있고 listedOnProfile이 true면, 슬랙용 한국어 평서문 한 줄만 답한다: `오늘 인스타 릴스 「<title>」 올렸습니다. <permalink> 다음: <next.date의 M/D> <next.time> 「<next.title>」` (next가 null이면 "다음: 예약된 편 없음").
   - 그 외(ok:false, listedOnProfile:false 등)는 첫 줄을 `JOB_FAILED: <error 요약>`으로 쓴다. 스크립트가 이미 큐에 failed와 사유를 기록한다.
3. 금지: 한 번 실행에 두 편 이상 게시, 하루 세 편 초과 게시, 다른 날짜 항목 게시(--date 사용 금지), 재시도 루프, 좋아요·팔로우·DM, 토큰·시크릿 출력.
