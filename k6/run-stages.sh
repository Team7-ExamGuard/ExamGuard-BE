#!/usr/bin/env bash
# 10 → 50 → 100 → 300명 단계 부하 (기준선 측정)
# 단계마다 시험을 새로 만들어 치르고, 결과를 k6/results/<날짜-시각>/<인원>.txt·.json에 남긴다
#
#   k6/run-stages.sh                              클러스터 (http://192.168.1.200)
#   BASE_URL=http://localhost:8080 k6/run-stages.sh
#   STAGES="50 300" EXAM_MIN=10 k6/run-stages.sh   다른 설정도 환경 변수로 넘기면 exam.js가 읽음
set -uo pipefail
cd "$(dirname "$0")"

export BASE_URL="${BASE_URL:-http://192.168.1.200}"
STAGES="${STAGES:-10 50 100 300}"
REST_SEC="${REST_SEC:-60}" # 단계 사이 쉬는 시간 (BE HPA는 5분 지켜본 뒤에 줄어듦 — 단계마다 3개에서 시작하려면 360)

out="results/$(date +%m%d-%H%M)"
mkdir -p "$out"
last="${STAGES##* }"

for n in $STAGES; do
  echo "===== ${n}명 · $(date +%T) ====="
  k6 run -e STUDENTS="$n" --summary-export "$out/${n}.json" exam.js 2>&1 | tee "$out/${n}.txt"
  [ "$n" = "$last" ] || sleep "$REST_SEC"
done

echo "결과: k6/$out"
