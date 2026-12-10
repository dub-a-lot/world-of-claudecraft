// Pure half of the warrior raid DPS probe (scripts/lib/warrior_dps_core.mjs):
// search-space shape, statistics, and the report renderer.
import { describe, expect, it } from 'vitest';
import {
  armsPolicies,
  averageRecords,
  type Cell,
  describePolicy,
  furyPolicies,
  isTankSwingTick,
  maxWindowSum,
  meanSe,
  NYTHRAXIS_SWING,
  parityBar,
  parityRatio,
  policyKey,
  quantile,
  ROW_IDS,
  renderAoeSection,
  renderPvpSection,
  renderReport,
  SCENARIOS,
  summarizePvp,
  summarizeRuns,
  tankSwingRaw,
  topK,
} from '../scripts/lib/warrior_dps_core.mjs';
import { WARRIOR_ROWS } from '../src/sim/content/warrior_rows';

describe('fixed fight setup', () => {
  it('every row key names a live warrior row option', () => {
    const live = new Set(
      // biome-ignore lint/suspicious/noExplicitAny: walk the authored rows loosely.
      (WARRIOR_ROWS as any[]).flatMap((row: any) => row.options.map((o: any) => o.id)),
    );
    for (const id of Object.values(ROW_IDS)) expect(live.has(id), id).toBe(true);
  });

  it('the boss swing stays inside the authored range and fires every 2.6 sec', () => {
    for (let t = 0; t < 2000; t++) {
      const raw = tankSwingRaw(t);
      expect(raw).toBeGreaterThanOrEqual(NYTHRAXIS_SWING.min);
      expect(raw).toBeLessThanOrEqual(NYTHRAXIS_SWING.max);
    }
    const swings = Array.from({ length: 20 * 26 }, (_, t) => t).filter(isTankSwingTick);
    expect(swings.length).toBe(10);
    expect(swings[1] - swings[0]).toBe(52);
  });

  it('covers the four parity scenarios plus the unbuffed reference', () => {
    expect(SCENARIOS.map((s) => s.id)).toEqual([
      'normal',
      'normal_tank',
      'heroic',
      'heroic_tank',
      'normal_unbuffed',
    ]);
  });
});

describe('search space', () => {
  it('arms policies are unique and cross every row option', () => {
    const pool = armsPolicies();
    expect(new Set(pool.map(policyKey)).size).toBe(pool.length);
    expect(new Set(pool.map((p) => p.t4))).toEqual(new Set(['am', 'cmast', 'rhythm']));
    expect(new Set(pool.map((p) => p.sdAt))).toEqual(new Set([0, 30]));
    for (const p of pool) {
      expect(p.order).toContain('sd');
      expect(p.order).toContain('exec');
      expect(p.order.indexOf('breachmaker')).toBeLessThanOrEqual(3);
    }
  });

  it('fury policies are unique and always lead with the execute token', () => {
    const pool = furyPolicies();
    expect(new Set(pool.map(policyKey)).size).toBe(pool.length);
    for (const p of pool) expect(p.order[0]).toBe('exec');
  });

  it('policyKey distinguishes thresholds', () => {
    const a = armsPolicies()[0];
    expect(policyKey({ ...a, sdAt: 0 })).not.toBe(policyKey({ ...a, sdAt: 30 }));
  });
});

describe('statistics', () => {
  it('meanSe uses the sample standard deviation', () => {
    const s = meanSe([1, 2, 3, 4]);
    expect(s.mean).toBe(2.5);
    expect(s.sd).toBeCloseTo(Math.sqrt(5 / 3), 10);
    expect(s.se).toBeCloseTo(Math.sqrt(5 / 3) / 2, 10);
    expect(meanSe([])).toEqual({ n: 0, mean: 0, sd: 0, se: 0 });
  });

  it('averageRecords treats a missing key as zero', () => {
    expect(averageRecords([{ a: 2, b: 4 }, { a: 4 }])).toEqual({ a: 3, b: 2 });
  });

  it('summarizeRuns folds dps, sources, casts, rage and idle time', () => {
    const s = summarizeRuns([
      { dps: 100, bySource: { x: 10 }, casts: { y: 2 }, endRage: 20, idleGcd: 1 },
      { dps: 200, bySource: { x: 30 }, casts: { y: 4 }, endRage: 40, idleGcd: 3 },
    ]);
    expect(s.mean).toBe(150);
    expect(s.bySource).toEqual({ x: 20 });
    expect(s.casts).toEqual({ y: 3 });
    expect(s.endRage).toBe(30);
    expect(s.idleGcd).toBe(2);
  });

  it('topK sorts by mean and breaks ties by policy key', () => {
    const [p0, p1, p2] = armsPolicies();
    const rows = [
      { mean: 10, policy: p0 },
      { mean: 30, policy: p1 },
      { mean: 30, policy: p2 },
    ];
    const top = topK(rows, 2);
    expect(top.map((r) => r.mean)).toEqual([30, 30]);
    expect(policyKey(top[0].policy) < policyKey(top[1].policy)).toBe(true);
  });

  it('parityRatio propagates both standard errors', () => {
    const r = parityRatio({ mean: 300, se: 3 }, { mean: 300, se: 3 });
    expect(r.ratio).toBe(1);
    expect(r.se).toBeCloseTo(Math.sqrt(2) * 0.01, 10);
  });

  it('parityBar is 40 columns at parity and marks overshoot', () => {
    expect(parityBar(1)).toBe('#'.repeat(40));
    expect(parityBar(0.5)).toBe('#'.repeat(20));
    expect(parityBar(1.05)).toBe(`${'#'.repeat(40)}++`);
  });
});

describe('PvP burst helpers', () => {
  it('maxWindowSum finds the heaviest span, end exclusive', () => {
    const hits = [
      { tick: 0, amount: 10 },
      { tick: 30, amount: 50 },
      { tick: 59, amount: 40 },
      { tick: 60, amount: 5 },
      { tick: 200, amount: 70 },
    ];
    expect(maxWindowSum(hits, 60)).toBe(100);
    expect(maxWindowSum(hits.slice(1), 60)).toBe(95);
    expect(maxWindowSum(hits, 30)).toBe(90);
    expect(maxWindowSum(hits, 1)).toBe(70);
    expect(maxWindowSum([], 60)).toBe(0);
  });

  it('quantile interpolates', () => {
    expect(quantile([4, 1, 3, 2], 0)).toBe(1);
    expect(quantile([4, 1, 3, 2], 1)).toBe(4);
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([], 0.5)).toBe(0);
  });
});

describe('PvP and AoE report sections', () => {
  const pvp = (
    kit: string,
    mode: 'kill' | 'full',
    seed: number,
    ttk: number | null,
    grave: number,
  ) => ({
    kit,
    spec: 'arms' as const,
    target: 'mage_frost',
    mode,
    seed,
    ttk,
    dps: 100 + seed,
    burst3: 0.5 + seed / 100,
    burst6: 0.8,
    maxHit: grave,
    maxGrave: grave,
    graves: 1,
  });
  const rows = [
    pvp('before', 'kill', 0, 6, 0.1),
    pvp('before', 'kill', 1, 8, 0.12),
    pvp('before', 'full', 0, null, 0.2),
    pvp('after', 'kill', 0, 5, 0.3),
    pvp('after', 'full', 0, null, 0.67),
  ];

  it('summarizePvp groups by kit, spec, target and mode and ignores a missing kill', () => {
    const s = summarizePvp(rows);
    expect(s).toHaveLength(4);
    const beforeKill = s.find((x) => x.kit === 'before' && x.mode === 'kill')!;
    expect(beforeKill.seeds).toBe(2);
    expect(beforeKill.ttk?.mean).toBe(7);
    expect(beforeKill.maxGrave).toBe(0.12);
    expect(s.find((x) => x.kit === 'after' && x.mode === 'full')!.ttk).toBeNull();
  });

  it('renderPvpSection puts before and after side by side', () => {
    const md = renderPvpSection(rows);
    expect(md).toContain('| Arms | mage_frost | 7.0 s | 50% | 20% | 5.0 s | 50% | 67% |');
    expect(md).toContain('n/a');
  });

  it('renderAoeSection lists every rotation row', () => {
    const md = renderAoeSection([
      {
        kit: 'after',
        policy: armsPolicies()[0],
        n: 30,
        mean: 250,
        sd: 5,
        se: 1,
        bySource: {},
        casts: {},
        endRage: 0,
        idleGcd: 0,
      },
    ]);
    expect(md).toContain('| after | Arms | ');
    expect(md).toContain('250.0 +/- 1.0');
  });
});

describe('renderReport', () => {
  const cell = (mean: number, spec: 'arms' | 'fury'): Cell => ({
    n: 40,
    mean,
    sd: 10,
    se: 1.5,
    bySource: { 'Auto Attack': mean / 2, Other: mean / 2 },
    casts: { slam: 20 },
    endRage: 12,
    idleGcd: 0.5,
    policy: spec === 'arms' ? armsPolicies()[0] : furyPolicies()[0],
  });

  it('renders headline, ablation deltas, rotations, sources and the config table', () => {
    const md = renderReport({
      meta: { generatedBy: 'test', totalFights: 1234, totalCells: 56 },
      kits: [
        {
          id: 'before',
          label: 'Before',
          finals: { normal: { arms: cell(270, 'arms'), fury: cell(360, 'fury') } },
        },
        {
          id: 'after',
          label: 'After',
          finals: { normal: { arms: cell(360, 'arms'), fury: cell(362, 'fury') } },
        },
      ],
      stages: [
        {
          kit: 'after',
          scenario: 'normal',
          spec: 'arms',
          stage: 1,
          policies: 10,
          seeds: 2,
          runs: 20,
        },
      ],
      ablation: [
        { label: 'After (all changes)', finals: { normal: cell(360, 'arms') } },
        { label: 'Mastery back at 10%', finals: { normal: cell(330, 'arms') } },
      ],
      leaderboards: { after: { normal: { arms: [cell(360, 'arms')], fury: [cell(362, 'fury')] } } },
      extra: '## Notes\n\nextra text',
    });
    expect(md).toContain('Total simulated fights: **1,234**');
    expect(md).toContain('75.0%');
    expect(md).toContain('99.4%');
    expect(md).toContain('330.0 +/- 1.5 (-30.0)');
    expect(md).toContain(describePolicy(armsPolicies()[0]).prio);
    expect(md).toContain('## Every configuration tested');
    expect(md).toContain('## Notes');
    expect(md).not.toMatch(/[\u2013\u2014]/);
    expect(md.endsWith('\n')).toBe(true);
  });
});
