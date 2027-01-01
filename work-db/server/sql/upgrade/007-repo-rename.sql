-- 저장소 이름이 바뀐 것(IYEN-398): 옛 줄은 기록으로 두고 renamed_to에 새 이름을 적는다. 그 저장소의 새 PR은 읽어 오지 않는다.
-- IYENTeam/memoryown의 줄이 있으면 changeroa/spdy.ai를 같은 검사, CI 필수로 더한다. 다시 돌려도 같다. 적용 순서는 README 8절.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = work;

ALTER TABLE repo_policy ADD COLUMN IF NOT EXISTS renamed_to text REFERENCES repo_policy;
INSERT INTO repo_policy (repo, required, ci_required) SELECT 'changeroa/spdy.ai', required, true FROM repo_policy WHERE repo = 'IYENTeam/memoryown'
  ON CONFLICT (repo) DO UPDATE SET ci_required = true;
UPDATE repo_policy SET renamed_to = 'changeroa/spdy.ai' WHERE repo = 'IYENTeam/memoryown';
COMMIT;
