import { describe, expect, it } from "vitest";
import {
  cutPeakValues,
  downsampleAligned,
  fillMissingMetricPoints,
  insertMetricGapSentinels,
  type TimedMetricPoint,
} from "@/components/instance/chartData";

describe("fillMissingMetricPoints", () => {
  it("keeps the newest sample's own timestamp instead of snapping it to the grid", () => {
    // 末点 (t=35) 不在 10ms 网格上；不能被拉回到 t=30。
    const points: TimedMetricPoint[] = [
      { time: 0, v: 1 },
      { time: 10, v: 2 },
      { time: 20, v: 3 },
      { time: 35, v: 9 },
    ];
    const filled = fillMissingMetricPoints(points, { intervalSeconds: 10, matchToleranceSeconds: 5 });
    const last = filled[filled.length - 1];
    expect(last.time).toBe(35);
    expect(last.v).toBe(9);
  });

  it("leaves on-grid series untouched at the trailing edge", () => {
    const points: TimedMetricPoint[] = [
      { time: 0, v: 1 },
      { time: 10, v: 2 },
      { time: 20, v: 3 },
    ];
    const filled = fillMissingMetricPoints(points, { intervalSeconds: 10, matchToleranceSeconds: 5 });
    expect(filled.map((p) => p.time)).toEqual([0, 10, 20]);
    expect(filled[filled.length - 1].v).toBe(3);
  });

  it("keeps a trailing sample outside the final grid tolerance", () => {
    const points: TimedMetricPoint[] = [
      { time: 0, v: 1 },
      { time: 10, v: 2 },
      { time: 20, v: 3 },
      { time: 36, v: 4 },
    ];

    const filled = fillMissingMetricPoints(points, {
      intervalSeconds: 10,
      matchToleranceSeconds: 5,
    });

    expect(filled.map((point) => point.time)).toEqual([0, 10, 20, 30, 36]);
    expect(filled[filled.length - 1].v).toBe(4);
  });

  it("prefers an exact trailing sample over an earlier point snapped to the same grid time", () => {
    const filled = fillMissingMetricPoints(
      [
        { time: 0, v: 1 },
        { time: 10, v: 2 },
        { time: 16, v: 3 },
        { time: 20, v: 4 },
      ],
      { intervalSeconds: 10, matchToleranceSeconds: 5 },
    );

    expect(filled[filled.length - 1]).toMatchObject({ time: 20, v: 4 });
  });
});

describe("cutPeakValues", () => {
  it("preserves genuine loss gaps instead of backfilling them (regression)", () => {
    const points = [
      { time: 1, t1: 50 },
      { time: 2, t1: 52 },
      { time: 3, t1: null }, // 丢包——必须保持为空缺
      { time: 4, t1: 51 },
      { time: 5, t1: 50 },
    ];

    const out = cutPeakValues(points, ["t1"]);

    expect(out[2].t1).toBeNull();
    // 周围的采样仍是真实数字 (EWMA 平滑后)，没有被置空。
    expect(typeof out[0].t1).toBe("number");
    expect(typeof out[4].t1).toBe("number");
  });

  it("does not invent values across a multi-point outage", () => {
    const points = [
      { time: 1, t1: 40 },
      { time: 2, t1: null },
      { time: 3, t1: null },
      { time: 4, t1: null },
      { time: 5, t1: 42 },
    ];

    const out = cutPeakValues(points, ["t1"]);

    expect(out[1].t1).toBeNull();
    expect(out[2].t1).toBeNull();
    expect(out[3].t1).toBeNull();
  });
});

describe("insertMetricGapSentinels — three-state ping semantics", () => {
  const opts = (intervals: Record<string, number>) => ({
    intervals: new Map(Object.entries(intervals)),
    matchToleranceRatio: 0.25,
  });
  const at = (points: TimedMetricPoint[], time: number) =>
    points.find((point) => point.time === time);

  it("keeps an off-phase anchor as undefined (spannable), not null", () => {
    // A 和 B 都每 60s 采样但错开 30s，所以各自建的 anchor 对方都没采过。这些 off-phase 格子
    // 必须保持 undefined，uPlot 才会跨过而非切断每条线——正是当初的空白图表 bug。
    const points: TimedMetricPoint[] = [
      { time: 0, A: 10 },
      { time: 30, B: 20 },
      { time: 60, A: 11 },
      { time: 90, B: 21 },
      { time: 120, A: 12 },
      { time: 150, B: 22 },
    ];

    const out = insertMetricGapSentinels(points, opts({ A: 60, B: 60 }));

    const p0 = at(out, 0)!;
    expect(p0.A).toBe(10);
    expect(p0.B).toBeUndefined();
    const p30 = at(out, 30)!;
    expect(p30.B).toBe(20);
    expect(p30.A).toBeUndefined();
  });

  it("preserves real loss (null) as a break", () => {
    const points: TimedMetricPoint[] = [
      { time: 0, A: 10 },
      { time: 60, A: null }, // value < 0（丢包）已被分桶器编码成 null；0 是亚毫秒成功，不入此列
      { time: 120, A: 12 },
    ];

    const out = insertMetricGapSentinels(points, opts({ A: 60 }));

    expect(at(out, 60)!.A).toBeNull();
  });

  it("tolerates a single missed sample (gap <= 2x interval)", () => {
    const points: TimedMetricPoint[] = [
      { time: 0, A: 10 },
      { time: 120, A: 12 }, // 60 处漏了一个采样 → 空缺正好是 2 倍 interval
      { time: 180, A: 13 },
    ];

    const out = insertMetricGapSentinels(points, opts({ A: 60 }));

    expect(out.every((point) => point.A !== null)).toBe(true);
  });

  it("bridges up to two consecutive missed samples (gap <= 3x interval)", () => {
    // 连续漏两次采样 → 空缺正好 3 倍 interval，仍视为抖动/漏采而非中断，保持可跨过(不插 null)。
    const points: TimedMetricPoint[] = [
      { time: 0, A: 10 },
      { time: 180, A: 13 }, // 60、120 两处漏采 → 空缺 = 3 倍 interval
      { time: 240, A: 14 },
    ];

    const out = insertMetricGapSentinels(points, opts({ A: 60 }));

    expect(out.every((point) => point.A !== null)).toBe(true);
  });

  it("breaks once the gap exceeds 6x interval", () => {
    // 空缺 = 7 倍 interval（> 桥接阈值 6×=360s）→ 真实较长中断，必须插 null 断点。
    const points: TimedMetricPoint[] = [
      { time: 0, A: 10 },
      { time: 420, A: 14 }, // 中间漏采 6 次 → 空缺 = 7 倍 interval
      { time: 480, A: 15 },
    ];

    const out = insertMetricGapSentinels(points, opts({ A: 60 }));

    expect(out.some((point) => point.A === null)).toBe(true);
  });

  it("breaks only the gapped task on a long outage, sparing co-located anchors", () => {
    // A 在 60..480 间中断（空缺 7×interval > 阈值），而 B 持续采样。A 的断点必须落到 B 的
    // anchor 上 (合并而非跳过)，且不能破坏 B 的真实值。
    const points: TimedMetricPoint[] = [
      { time: 0, A: 10, B: 100 },
      { time: 60, A: 11, B: 101 },
      { time: 120, B: 102 },
      { time: 180, B: 103 },
      { time: 240, B: 104 },
      { time: 300, B: 105 },
      { time: 360, B: 106 },
      { time: 420, B: 107 },
      { time: 480, A: 15, B: 108 },
    ];

    const out = insertMetricGapSentinels(points, opts({ A: 60, B: 60 }));

    const p120 = at(out, 120)!;
    expect(p120.A).toBeNull(); // A 断开，合并到 B 已有的 anchor 上
    expect(p120.B).toBe(102); // B 不受影响
  });

  it("merges sentinels when multiple tasks gap at the same time", () => {
    // A 和 B 都在 60..480 间中断（空缺 7×interval）且其间没有 anchor，所以各自在相同的期望
    // 时间播下哨兵——第二个必须合并而非覆盖。
    const points: TimedMetricPoint[] = [
      { time: 0, A: 10, B: 100 },
      { time: 60, A: 11, B: 101 },
      { time: 480, A: 15, B: 105 },
    ];

    const out = insertMetricGapSentinels(points, opts({ A: 60, B: 60 }));

    const p120 = at(out, 120)!;
    expect(p120).toBeDefined();
    expect(p120!.A).toBeNull();
    expect(p120!.B).toBeNull();
  });

  it("ensures long out-of-phase outage marks all intermediate anchors as null", () => {
    // 两个错相采样任务在经历长达 5000 秒的中断时，中间所有 anchor 对处于中断的 task 必须为 null，
    // 不能落入 undefined，从而避免 uPlot 提前终止 gap clip 画出虚假连线。
    const points: TimedMetricPoint[] = [
      { time: 0, A: 10, B: 20 },
      { time: 60, A: 11 },
      { time: 90, B: 21 },
      { time: 5090, A: 15 },
      { time: 5120, B: 25 },
    ];

    const out = insertMetricGapSentinels(points, opts({ A: 60, B: 60 }));

    // 检查在 90 到 5090 之间的每一个 anchor，A 都必须为 null（不能是 undefined）
    const gapPointsForA = out.filter((p) => p.time > 90 && p.time < 5090);
    expect(gapPointsForA.length).toBeGreaterThan(0);
    for (const p of gapPointsForA) {
      expect(p.A).toBeNull();
    }

    // 检查在 90 到 5120 之间的每一个 anchor，B 都必须为 null
    const gapPointsForB = out.filter((p) => p.time > 90 && p.time < 5120);
    expect(gapPointsForB.length).toBeGreaterThan(0);
    for (const p of gapPointsForB) {
      expect(p.B).toBeNull();
    }
  });
});

describe("downsampleAligned", () => {
  it("preserves valid latency in partial-loss buckets while breaking all-loss buckets", () => {
    const partialLoss = downsampleAligned(
      [0, 10, 20, 30],
      [[10, null, 14, 16]],
      2,
    );

    expect(partialLoss.times).toHaveLength(2);
    expect(partialLoss.perTask[0][0]).toBe(10);
    expect(partialLoss.perTask[0][1]).toBe(15);

    const allLoss = downsampleAligned(
      [0, 10, 20, 30],
      [[null, null, 14, 16]],
      2,
    );

    expect(allLoss.perTask[0][0]).toBeNull();
    expect(allLoss.perTask[0][1]).toBe(15);
  });

  it("keeps off-phase-only buckets undefined", () => {
    const out = downsampleAligned(
      [0, 10, 20, 30],
      [[undefined, undefined, 14, 16]],
      2,
    );

    expect(out.perTask[0][0]).toBeUndefined();
    expect(out.perTask[0][1]).toBe(15);
  });

  it("averages by default but pushes through a real spike when preservePeaks=true", () => {
    // 桶0 = {50, 500} 含尖峰；桶1 = {50, 52} 平坦。
    const mean = downsampleAligned([0, 10, 20, 30], [[50, 500, 50, 52]], 2);
    expect(mean.perTask[0][0]).toBe(275); // 默认均值把尖峰摊平

    const peak = downsampleAligned([0, 10, 20, 30], [[50, 500, 50, 52]], 2, true);
    expect(peak.perTask[0][0]).toBe(500); // 保峰：尖峰穿透
    expect(peak.perTask[0][1]).toBe(51); // 平坦桶仍取均值，基线干净
  });

  it("keeps valid spikes across partial loss and breaks only on genuine all-loss buckets in preservePeaks mode", () => {
    const partial = downsampleAligned([0, 10, 20, 30], [[50, null, 14, 16]], 2, true);
    expect(partial.perTask[0][0]).toBe(50);
    expect(partial.perTask[0][1]).toBe(15);

    const allNull = downsampleAligned([0, 10, 20, 30], [[null, null, 14, 16]], 2, true);
    expect(allNull.perTask[0][0]).toBeNull();
    expect(allNull.perTask[0][1]).toBe(15);
  });

  it("keeps 16+ staggered tasks continuous across occasional loss while preserving a real outage gap", () => {
    const taskCount = 16;
    const taskKeys = Array.from({ length: taskCount }, (_, index) => String(index + 1));
    const intervals = new Map(taskKeys.map((key) => [key, 60] as const));
    const points: TimedMetricPoint[] = [];

    // 4h window: active 0..3600s, real outage 3600..7200s, active 7200..14400s
    for (let t = 0; t <= 14400; t += 15) {
      if (t > 3600 && t < 7200) continue;
      const point: TimedMetricPoint = { time: t };
      let hasAny = false;
      for (let s = 0; s < taskCount; s += 1) {
        if ((t + s * 4) % 60 === 0) {
          // 偶发单点丢包不应把整段折线切碎
          const isOccasionalLoss = s === 0 && t === 1800;
          point[taskKeys[s]] = isOccasionalLoss ? null : 140 + s * 2;
          hasAny = true;
        }
      }
      if (hasAny) points.push(point);
    }

    const withSentinels = insertMetricGapSentinels(points, {
      intervals,
      defaultInterval: 60,
      matchToleranceRatio: 0.25,
    });
    const times = withSentinels.map((point) => point.time);
    const perTask = taskKeys.map((key) => withSentinels.map((point) => point[key]));
    const reduced = downsampleAligned(times, perTask, 160, true);

    const activeFirstHalf = reduced.times
      .map((time, idx) => ({ time, value: reduced.perTask[0][idx] }))
      .filter(({ time }) => time <= 3500);
    const outageWindow = reduced.times
      .map((time, idx) => ({ time, value: reduced.perTask[0][idx] }))
      .filter(({ time }) => time > 3700 && time < 7100);

    expect(activeFirstHalf.length).toBeGreaterThan(20);
    expect(activeFirstHalf.every(({ value }) => typeof value === "number")).toBe(true);
    expect(outageWindow.length).toBeGreaterThan(0);
    expect(outageWindow.every(({ value }) => value === null)).toBe(true);
  });
});
