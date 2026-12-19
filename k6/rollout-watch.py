#!/usr/bin/env python3
"""배포 진행 기록: ArgoCD와 BE Deployment 상태가 바뀔 때마다 한 줄씩 CSV로 남긴다 (조회만 함)

  k6/rollout-watch.py k6/results/rollout-1.watch.csv     Ctrl+C로 끝냄

시각은 k6 CSV와 맞추려고 맥북 시계로 찍는다. 약 1초마다 조회한다.
CP 노드(cp2)에는 호스트 laptop-1을 거쳐 접속한다 (VM에는 자기 호스트의 SSH 키가 등록돼 있음).
다른 경로는 CP_SSH로 지정: CP_SSH="ssh desktop ssh ubuntu@192.168.1.11" k6/rollout-watch.py …
"""
import argparse
import csv
import os
import shlex
import subprocess
import sys
import time
from datetime import datetime

FIELDS = ["ts_ms", "revision", "sync", "health", "tag", "replicas", "updated", "available", "pods"]

# 한 줄 = 리비전|sync|health|이미지|전체|새 버전|사용 가능|Pod 목록(이름=이미지=Ready=대기 이유=종료 시각)
REMOTE = r"""
while :; do
  a=$(kubectl --request-timeout=5s -n argocd get application examguard -o jsonpath='{.status.sync.revision}|{.status.sync.status}|{.status.health.status}') &&
  d=$(kubectl --request-timeout=5s -n examguard get deploy examguard-backend -o jsonpath='{.spec.template.spec.containers[0].image}|{.status.replicas}|{.status.updatedReplicas}|{.status.availableReplicas}') &&
  p=$(kubectl --request-timeout=5s -n examguard get pods -l app=examguard-backend -o jsonpath='{range .items[*]}{.metadata.name}={.spec.containers[0].image}={.status.containerStatuses[0].ready}={.status.containerStatuses[0].state.waiting.reason}={.metadata.deletionTimestamp} {end}') &&
  echo "$a|$d|$p"
  sleep 0.5
done
"""


def short_pods(raw):
    pods = []
    for item in raw.split():
        name, image, ready, waiting, deleting = item.split("=")
        state = "종료중" if deleting else "Ready" if ready == "true" else waiting or "준비중"
        pods.append(f"{name.rsplit('-', 1)[-1]}:{image.rsplit(':', 1)[-1][:7]}:{state}")
    return " ".join(sorted(pods))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("out")
    parser.add_argument("--seconds", type=float, help="이 시간이 지나면 끝냄 (기본: Ctrl+C까지)")
    args = parser.parse_args()
    if os.path.exists(args.out):
        sys.exit(f"이미 있는 파일입니다: {args.out}")

    base = shlex.split(os.environ.get(
        "CP_SSH", "ssh -o ConnectTimeout=5 laptop1 ssh -o ConnectTimeout=5 ubuntu@192.168.1.12"))
    proc = subprocess.Popen([*base, "bash", "-s"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    proc.stdin.write(REMOTE)
    proc.stdin.close()

    started = time.time()
    samples = 0
    last = None
    with open(args.out, "w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(FIELDS)
        try:
            for line in proc.stdout:
                now = time.time()
                parts = line.rstrip("\n").split("|", 7)
                if len(parts) == 8:
                    samples += 1
                    rev, sync, health, image, total, updated, available, pods = parts
                    row = [rev[:7], sync, health, image.rsplit(":", 1)[-1][:7],
                           total or "0", updated or "0", available or "0", short_pods(pods)]
                    if row != last:
                        last = row
                        writer.writerow([int(now * 1000), *row])
                        f.flush()
                        print(datetime.fromtimestamp(now).strftime("%H:%M:%S"), *row, flush=True)
                if args.seconds and now - started > args.seconds:
                    break
        except KeyboardInterrupt:
            pass
        finally:
            proc.terminate()
    if not samples:
        sys.exit("상태를 한 번도 못 읽었습니다 — CP 노드 접속을 확인하세요")
    print(f"조회 {samples}번, 평균 간격 {(time.time() - started) / samples:.1f}초 → {args.out}")


main()
