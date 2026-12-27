#!/usr/bin/env python3
"""交替测量多个提交的编译与测试耗时。

用法：python3 scripts/benchmarks/rust-build.py --work <空目录> --out result.json 名称=提交 [名称=提交 ...]

每个提交使用独立检出与独立 target，按轮次交替执行，记录墙钟、CPU 时间与 1 分钟负载。
依赖需已下载；测试统一使用 LC_ALL=C。
"""
import argparse, json, os, resource, shutil, statistics, subprocess, time
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--work", type=Path, required=True)
parser.add_argument("--out", type=Path, required=True)
parser.add_argument("--rounds", type=int, default=3)
parser.add_argument("sides", nargs="+")
options = parser.parse_args()
repo = Path(__file__).resolve().parents[2]
sides = dict(item.split("=", 1) for item in options.sides)
samples = []


def run(side, step, argv, round_no):
    root = options.work / side
    env = {**os.environ, "LC_ALL": "C", "CARGO_TARGET_DIR": str(options.work / f"{side}-target"),
           "CARGO_NET_OFFLINE": "true"}
    load = os.getloadavg()[0]
    before, start = resource.getrusage(resource.RUSAGE_CHILDREN), time.monotonic()
    with open(options.work / f"{side}-{step}-{round_no}.log", "wb") as log:
        code = subprocess.run(argv, cwd=root, env=env, stdout=log, stderr=subprocess.STDOUT).returncode
    wall, after = time.monotonic() - start, resource.getrusage(resource.RUSAGE_CHILDREN)
    cpu = after.ru_utime + after.ru_stime - before.ru_utime - before.ru_stime
    samples.append(dict(side=side, step=step, round=round_no, wall=round(wall, 1), cpu=round(cpu, 1),
                        load=round(load, 1), code=code, command=" ".join(argv)))
    print(samples[-1], flush=True)
    options.out.write_text(json.dumps(dict(sides=sides, samples=samples), ensure_ascii=False, indent=1))


def touch(side, names, round_no):
    path = next(options.work / side / name for name in names if (options.work / side / name).exists())
    with path.open("a") as file:
        file.write(f"\n// benchmark round {round_no}\n")


options.work.mkdir(parents=True, exist_ok=True)
for side, commit in sides.items():
    subprocess.run(["git", "clone", "-q", "--shared", "--no-checkout", str(repo), str(options.work / side)], check=True)
    subprocess.run(["git", "checkout", "-q", commit], cwd=options.work / side, check=True)
    os.symlink(repo / "node_modules", options.work / side / "node_modules")

DESKTOP = ["--locked", "--manifest-path", "src-tauri/Cargo.toml"]
AGENT = ["--locked", "--manifest-path", "remote-agent/v2/Cargo.toml"]
GIT = ["src-tauri/crates/twiglane-git/src/ops.rs", "src-tauri/src/git/ops.rs"]
for round_no in range(1, options.rounds + 1):
    order = list(sides) if round_no % 2 else list(reversed(sides))
    for side in order:
        shutil.rmtree(options.work / f"{side}-target", ignore_errors=True)
        workspace = ["--workspace"] if (options.work / side / "src-tauri/crates").exists() else []
        run(side, "clean-build", ["cargo", "build", *DESKTOP], round_no)
        run(side, "clean-build-agent", ["cargo", "build", *AGENT], round_no)
        touch(side, GIT, round_no)
        run(side, "git-edit-build", ["cargo", "build", *DESKTOP], round_no)
        touch(side, ["src-tauri/src/lib.rs"], round_no)
        run(side, "entry-edit-build", ["cargo", "build", *DESKTOP], round_no)
        run(side, "test-compile", ["cargo", "test", "--no-run", *workspace, *DESKTOP], round_no)
        run(side, "test-compile-agent", ["cargo", "test", "--no-run", *AGENT], round_no)
        run(side, "rust-test", ["cargo", "test", "--no-fail-fast", *workspace, *DESKTOP], round_no)
        run(side, "rust-test-agent", ["cargo", "test", "--no-fail-fast", *AGENT], round_no)
        touch(side, GIT, f"{round_no}-test")
        run(side, "git-edit-test-compile", ["cargo", "test", "--no-run", *workspace, *DESKTOP], round_no)
    for side in order:
        run(side, "frontend-test", ["npm", "test", "--", "--maxWorkers=3"], round_no)

print("\n中位数（秒，墙钟 / CPU）")
for step in dict.fromkeys(item["step"] for item in samples):
    cells = []
    for side in sides:
        rows = [item for item in samples if item["step"] == step and item["side"] == side]
        cells.append(f"{side} {statistics.median(r['wall'] for r in rows):.1f}/{statistics.median(r['cpu'] for r in rows):.1f}")
    print(f"{step}: {'，'.join(cells)}")
