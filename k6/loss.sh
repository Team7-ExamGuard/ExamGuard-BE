#!/usr/bin/env bash
# 답안 유실 검사: k6가 저장 성공(200) 응답을 받은 답안이 DB에 모두 남아 있는지 대조한다
#
#   k6/loss.sh on                                  시험 전: 저장될 때마다 기록을 남기는 트리거를 DB에 건다
#   k6/loss.sh check <k6 CSV> [--cut 14:03:10.5]   시험 후: 유실 건수. --cut(전원 차단 시각)을 주면 저장 재개까지 걸린 시간도 계산
#   k6/loss.sh off                                 실험이 끝나면: 트리거와 기록 삭제
#
# exam.js의 answers_match로는 장애 순간의 유실을 알 수 없다. 저장·제출 요청마다 답안 전체를 보내서,
# 이미 저장된 답안이 사라져도 다음 요청이 덮어쓰기 때문이다. 그래서 저장 하나하나를 version으로 대조한다.
#
# CP: kubectl을 실행할 CP 노드 (실험에서 끄지 않는 장비). 로컬 DB는 PSQL로 psql 명령을 직접 지정:
#   PSQL="docker compose exec -T postgres psql -U examguard -d examguard" k6/loss.sh on
set -euo pipefail

CP="${CP:-ubuntu@192.168.1.12}"

# 표준 입력의 SQL을 지금 Primary에서 실행
sql() {
  if [ -n "${PSQL:-}" ]; then
    $PSQL -qAt -v ON_ERROR_STOP=1
  else
    # 장애조치 직후에는 꺼진 Pod에 예전 라벨이 남을 수 있어 라벨 대신 Cluster 상태에서 Primary를 찾는다
    ssh "$CP" 'kubectl -n examguard exec -i "$(kubectl -n examguard get cluster examguard-db -o jsonpath="{.status.currentPrimary}")" -c postgres -- psql -d examguard -qAt -v ON_ERROR_STOP=1'
  fi
}

case "${1:-}" in
  on)
    # 기록은 답안 저장과 같은 트랜잭션에 들어간다 → 저장이 남으면 기록도 남고, 저장이 사라지면 기록도 사라진다
    sql <<'SQL'
SET ROLE examguard; -- BE가 쓰는 계정이 기록을 남길 수 있게 같은 계정으로 만든다
BEGIN;
CREATE TABLE IF NOT EXISTS k6_save_log
(
    exam_id  BIGINT      NOT NULL,
    user_id  BIGINT      NOT NULL,
    version  INT         NOT NULL,
    saved_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE OR REPLACE FUNCTION k6_log_save() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO k6_save_log (exam_id, user_id, version) VALUES (NEW.exam_id, NEW.user_id, NEW.version);
    RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER k6_log_save
    AFTER UPDATE OF version ON attempts
    FOR EACH ROW WHEN (NEW.version IS DISTINCT FROM OLD.version)
    EXECUTE FUNCTION k6_log_save();
COMMIT;
SQL
    echo "저장 기록 켬 (테이블 k6_save_log, 트리거 k6_log_save)"
    ;;
  check)
    csv="${2:?k6 CSV 파일 경로가 필요합니다 (k6 run --out csv=파일)}"
    db="${csv%.csv}.db.csv"
    sql > "$db" <<'SQL'
COPY (
    SELECT l.exam_id, u.login_id, l.version
      FROM k6_save_log l JOIN users u ON u.id = l.user_id
     ORDER BY l.saved_at
) TO STDOUT WITH (FORMAT csv);
SQL
    python3 "$(dirname "$0")/loss-check.py" "$csv" "$db" "${@:3}"
    ;;
  off)
    sql <<'SQL'
BEGIN;
DROP TRIGGER IF EXISTS k6_log_save ON attempts;
DROP FUNCTION IF EXISTS k6_log_save();
DROP TABLE IF EXISTS k6_save_log;
COMMIT;
SQL
    echo "저장 기록 끔 (트리거·테이블 삭제)"
    ;;
  *)
    sed -n '2,6p' "$0"
    exit 2
    ;;
esac
