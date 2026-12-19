"""k6 CSV와 DB 저장 기록을 대조해 유실 건수를 센다. loss.sh check가 실행한다.

유실 = k6가 저장 성공(200) 응답을 받은 (학생, version) 중 DB 기록에 없는 것
"""
import argparse
import csv
import sys
from datetime import datetime
from urllib.parse import parse_qs

parser = argparse.ArgumentParser()
parser.add_argument("k6_csv")
parser.add_argument("db_csv")
parser.add_argument("--cut", help="전원 차단 시각 HH:MM:SS[.mmm] (맥북 시계 기준)")
args = parser.parse_args()


def clock(ms):
    return datetime.fromtimestamp(ms / 1000).strftime("%H:%M:%S.%f")[:-3]


acked = {}  # (학생, version) → 성공 응답을 받은 시각(ms)
exams = set()
failed = []  # 저장 실패 시각(ms). k6 save_ok와 같은 기준 (2xx·STALE_VERSION이 아닌 응답)
with open(args.k6_csv, newline="") as f:
    for row in csv.DictReader(f):
        name = row["metric_name"]
        if name == "acked_version":
            tags = parse_qs(row["extra_tags"])
            exams.add(tags["exam"][0])
            acked[(tags["login"][0], int(float(row["metric_value"])))] = int(row["timestamp"])
        elif name == "save_ok" and float(row["metric_value"]) == 0:
            failed.append(int(row["timestamp"]))

if not acked:
    sys.exit("k6 CSV에 저장 성공 기록(acked_version)이 없습니다")
if len(exams) != 1:
    sys.exit(f"시험이 하나여야 합니다: {sorted(exams)} — CSV 파일은 실행할 때마다 새로 만드세요")
if min(acked.values()) < 10**12:
    sys.exit("CSV 시각이 초 단위입니다 — K6_CSV_TIME_FORMAT=unix_milli를 붙여 k6를 실행하세요")
exam = exams.pop()

with open(args.db_csv, newline="") as f:
    stored = {(login, int(version)) for exam_id, login, version in csv.reader(f) if exam_id == exam}
if not stored:
    sys.exit(f"DB에 시험 {exam}의 저장 기록이 없습니다 — 시험 전에 loss.sh on을 실행했는지 확인하세요")

lost = sorted(acked.keys() - stored, key=acked.get)
print(f"시험 {exam} · 학생 {len({login for login, _ in acked})}명")
print(f"저장 성공 응답  {len(acked)}건")
print(f"답안 유실       {len(lost)}건")
for login, version in lost[:20]:
    print(f"  {login} v{version} · 성공 응답 {clock(acked[(login, version)])}")
if len(lost) > 20:
    print(f"  … 외 {len(lost) - 20}건")
print(f"저장 실패       {len(failed)}건")

# 저장 재개: 전원 차단 뒤 저장 성공이 가장 오래 끊겼다가 다시 나온 시각
if args.cut:
    times = sorted(acked.values())
    day = datetime.fromtimestamp(times[0] / 1000).date()
    cut = datetime.combine(day, datetime.strptime(args.cut, "%H:%M:%S.%f" if "." in args.cut else "%H:%M:%S").time())
    cut_ms = cut.timestamp() * 1000
    before = [t for t in times if t < cut_ms]
    after = [t for t in times if t >= cut_ms]
    if not before or not after:
        sys.exit(f"--cut {args.cut}이 저장이 있던 구간({clock(times[0])} ~ {clock(times[-1])}) 밖입니다")
    points = [before[-1], *after]
    stop, resume = max(zip(points, points[1:]), key=lambda gap: gap[1] - gap[0])
    print(f"저장 끊김       {clock(stop)} → {clock(resume)} ({(resume - stop) / 1000:.1f}초)")
    print(f"저장 재개       차단 +{(resume - cut_ms) / 1000:.1f}초")
    late = [t for t in failed if t >= cut_ms]
    if late:
        print(f"마지막 저장 실패 차단 +{(max(late) - cut_ms) / 1000:.1f}초")

sys.exit(1 if lost else 0)
