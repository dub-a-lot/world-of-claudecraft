// Warrior raid DPS probe: Battlecraft (arms) against Bloodrush (fury) on the
// real deterministic Sim. Thin orchestrator; the fight itself is
// scripts/warrior_dps_harness.ts and the pure plan/stats/report half is
// scripts/lib/warrior_dps_core.mjs (pinned by tests/warrior_dps_core.test.ts).
//
//   npx tsx scripts/warrior_dps_probe.ts campaign --kit after [--out DIR] [--jobs 8] [--quick]
//   npx tsx scripts/warrior_dps_probe.ts aoe --kit after [--seeds 20] [--aoe-out FILE]
//   npx tsx scripts/warrior_dps_probe.ts report [--out DIR]
//
// `campaign` runs the two-stage rotation search for one KIT (a tree state,
// optionally with ablation patches) over every scenario and appends every
// cell to DIR/runs.jsonl; `report` renders DIR/README.md from runs.jsonl, or
// from runs.jsonl.gz when only the committed, compressed copy is present.
// The "before" kit is measured by running this same file on a checkout of
// the release branch (`--kit before`), so the baseline is the real old tree,
// not a reconstruction. No npm alias on purpose (scripts/CLAUDE.md: a new
// package.json entry invalidates a fingerprinted GLB).
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  armsPolicies,
  furyPolicies,
  policyKey,
  renderAoeSection,
  renderPvpSection,
  renderReport,
  SCENARIOS,
  summarizeRuns,
  topK,
} from './lib/warrior_dps_core.mjs';

type Row = Record<string, unknown> & { mean: number; se: number; policy: { spec: string } };

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name: string, dflt?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const flag = (name: string) => args.includes(`--${name}`);
const OUT = opt('out', 'docs/balance/battlecraft-dps') as string;
const JOBS = Number(opt('jobs', String(Math.max(1, Math.min(8, cpus().length)))));

interface Job {
  kit: string;
  patches: string[];
  scenario: (typeof SCENARIOS)[number];
  stage: number;
  policy: { spec: string };
  seeds: number[];
}

async function runWorker(jobFile: string, outFile: string, shard: number, shards: number) {
  const jobs: Job[] = JSON.parse(readFileSync(jobFile, 'utf8'));
  const patches = jobs[0]?.patches ?? [];
  // Ablation patches must land before any Sim exists, so import lazily.
  // The "before" kit runs on a release checkout that predates the ablation
  // module's imports, so it is only loaded when a patch is asked for.
  if (patches.length > 0) {
    const { applyAblations } = await import('./warrior_dps_ablations');
    applyAblations(patches);
  }
  const { runFight } = await import('./warrior_dps_harness');
  jobs.forEach((job, idx) => {
    if (idx % shards !== shard) return;
    // biome-ignore lint/suspicious/noExplicitAny: policy shape is validated by the harness.
    const runs = job.seeds.map((seed) => runFight(job.policy as any, job.scenario, seed));
    const s = summarizeRuns(runs);
    appendFileSync(
      outFile,
      `${JSON.stringify({
        kit: job.kit,
        patches: job.patches,
        scenario: job.scenario.id,
        stage: job.stage,
        policy: job.policy,
        seeds: job.seeds,
        ...s,
      })}\n`,
    );
  });
}

function runShards(jobs: Job[]): Promise<Row[]> {
  const dir = join(tmpdir(), `warrior_dps_${process.pid}_${jobs.length}_${Date.now() % 1e9}`);
  mkdirSync(dir, { recursive: true });
  const jobFile = join(dir, 'jobs.json');
  const outFile = join(dir, 'out.jsonl');
  writeFileSync(jobFile, JSON.stringify(jobs));
  writeFileSync(outFile, '');
  const shards = Math.min(JOBS, jobs.length);
  let done = 0;
  return new Promise((resolve, reject) => {
    for (let s = 0; s < shards; s++) {
      const child = spawn(
        process.execPath,
        [
          ...process.execArgv,
          process.argv[1],
          'worker',
          jobFile,
          outFile,
          String(s),
          String(shards),
        ],
        { stdio: ['ignore', 'ignore', 'inherit'] },
      );
      child.on('exit', (code) => {
        if (code !== 0) return reject(new Error(`worker ${s} exited ${code}`));
        if (++done === shards) {
          const rows = readFileSync(outFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l));
          if (rows.length !== jobs.length)
            return reject(new Error(`expected ${jobs.length} rows, got ${rows.length}`));
          resolve(rows);
        }
      });
    }
  });
}

const seeds = (n: number, base: number) => Array.from({ length: n }, (_, i) => base + i);

async function campaign() {
  const kit = opt('kit', 'after') as string;
  const patches = (opt('patches', '') as string).split(',').filter(Boolean);
  const quick = flag('quick');
  const scenarioIds = (opt('scenarios', SCENARIOS.map((s) => s.id).join(',')) as string).split(',');
  const specs = (opt('specs', 'arms,fury') as string).split(',');
  const stage1Seeds = Number(opt('s1-seeds', quick ? '1' : '2'));
  const stage2Seeds = quick ? 4 : 40;
  const keep = quick ? 3 : 25;
  // `--finalists-from KIT`: skip the search and re-score that kit's stage-1
  // finalists (an ablation measures the same rotations on a patched tree).
  const finalistsFrom = opt('finalists-from');
  mkdirSync(OUT, { recursive: true });
  const runsFile = join(OUT, 'runs.jsonl');
  // Prior rows feed `--finalists-from` and let an interrupted campaign resume:
  // a (scenario, spec) whose stage 2 already landed for this kit is skipped.
  const prior: Row[] = existsSync(runsFile)
    ? readFileSync(runsFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  for (const scenario of SCENARIOS.filter((s) => scenarioIds.includes(s.id))) {
    for (const spec of specs) {
      const done = prior.some(
        (r) =>
          r.kit === kit && r.scenario === scenario.id && r.policy.spec === spec && r.stage === 2,
      );
      if (done) {
        console.log(`${kit} ${scenario.id} ${spec}: already in ${runsFile}, skipped`);
        continue;
      }
      const pool = spec === 'arms' ? armsPolicies() : furyPolicies();
      const t0 = Date.now();
      const s1 = finalistsFrom
        ? []
        : await runShards(
            pool.map((policy) => ({
              kit,
              patches,
              scenario,
              stage: 1,
              policy,
              seeds: seeds(stage1Seeds, 1000),
            })),
          );
      const finalists = finalistsFrom
        ? topK(
            prior.filter(
              (r) =>
                r.kit === finalistsFrom &&
                r.scenario === scenario.id &&
                r.policy.spec === spec &&
                r.stage === 1,
            ),
            keep,
          )
        : topK(s1, keep);
      if (finalists.length === 0) throw new Error(`no finalists for ${scenario.id} ${spec}`);
      const s2 = await runShards(
        finalists.map((r) => ({
          kit,
          patches,
          scenario,
          stage: 2,
          policy: r.policy,
          seeds: seeds(stage2Seeds, 5000),
        })),
      );
      for (const r of [...s1, ...s2]) appendFileSync(runsFile, `${JSON.stringify(r)}\n`);
      const best = topK(s2, 1)[0];
      console.log(
        `${kit} ${scenario.id} ${spec}: ${s1.length || pool.length} policies x ${finalistsFrom ? 0 : stage1Seeds} + ${finalists.length} x ${stage2Seeds} seeds, best ${best.mean.toFixed(1)} +/- ${best.se.toFixed(1)} (${((Date.now() - t0) / 1000).toFixed(0)}s) ${policyKey(best.policy)}`,
      );
    }
  }
}

function report() {
  const plain = join(OUT, 'runs.jsonl');
  const text = existsSync(plain)
    ? readFileSync(plain, 'utf8')
    : gunzipSync(readFileSync(`${plain}.gz`)).toString('utf8');
  const rows: Row[] = text
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const kitMeta = JSON.parse(readFileSync(join(OUT, 'kits.json'), 'utf8')) as {
    kits: { id: string; label: string; ablation?: boolean }[];
  };
  const extraFile = join(OUT, 'notes.md');
  const jsonl = (f: string) =>
    existsSync(join(OUT, f))
      ? readFileSync(join(OUT, f), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  const pvpRows = jsonl('pvp.jsonl');
  const aoeRows = jsonl('aoe.jsonl');
  const by = (kit: string, scen: string, spec: string, stage: number) =>
    rows.filter(
      (r) => r.kit === kit && r.scenario === scen && r.policy.spec === spec && r.stage === stage,
    );
  const kits = [];
  const ablation = [];
  const leaderboards: Record<string, Record<string, { arms: Row[]; fury: Row[] }>> = {};
  const stages = [];
  for (const k of kitMeta.kits) {
    const finals: Record<string, { arms: Row; fury: Row }> = {};
    const armsOnly: Record<string, Row> = {};
    leaderboards[k.id] = {};
    for (const s of SCENARIOS) {
      const pick = (spec: string) => topK(by(k.id, s.id, spec, 2), 1)[0];
      const arms = pick('arms');
      const fury = pick('fury');
      if (arms) armsOnly[s.id] = arms;
      if (arms && fury) finals[s.id] = { arms, fury };
      leaderboards[k.id][s.id] = {
        arms: topK(by(k.id, s.id, 'arms', 2), 10),
        fury: topK(by(k.id, s.id, 'fury', 2), 10),
      };
      for (const spec of ['arms', 'fury']) {
        for (const stage of [1, 2]) {
          const cells = by(k.id, s.id, spec, stage);
          if (!cells.length) continue;
          const nSeeds = (cells[0].seeds as number[]).length;
          stages.push({
            kit: k.id,
            scenario: s.id,
            spec,
            stage,
            policies: cells.length,
            seeds: nSeeds,
            runs: cells.length * nSeeds,
          });
        }
      }
    }
    if (k.ablation) ablation.push({ label: k.label, finals: armsOnly });
    else kits.push({ id: k.id, label: k.label, finals });
    if (k.id === 'after') ablation.unshift({ label: `${k.label} (all changes)`, finals: armsOnly });
  }
  const totalFights = rows.reduce((a, r) => a + (r.seeds as number[]).length, 0);
  const md = renderReport({
    meta: {
      generatedBy: 'npx tsx scripts/warrior_dps_probe.ts report',
      totalFights,
      totalCells: rows.length,
    },
    kits,
    stages,
    ablation,
    leaderboards,
    extra: [
      pvpRows.length ? renderPvpSection(pvpRows) : '',
      aoeRows.length ? renderAoeSection(aoeRows) : '',
      existsSync(extraFile) ? readFileSync(extraFile, 'utf8') : '',
    ]
      .filter(Boolean)
      .join('\n'),
  });
  writeFileSync(join(OUT, 'README.md'), md);
  console.log(`wrote ${join(OUT, 'README.md')} (${rows.length} cells, ${totalFights} fights)`);
}

// AoE check: fixed AoE rotations on five packed dummies (raid buffs, normal),
// so a change aimed at single target can be seen not to break cleave damage.
async function aoe() {
  const { runFight } = await import('./warrior_dps_harness');
  const kit = opt('kit', 'after') as string;
  const n = Number(opt('seeds', '20'));
  const out = opt('aoe-out', join(OUT, 'aoe.jsonl')) as string;
  const scenario = {
    ...SCENARIOS[0],
    id: 'aoe5',
    label: 'Five targets, raid buffs',
    extraTargets: 4,
  };
  const armsAoe = [
    'sweeping_strikes',
    'cleave',
    'exec',
    'sd',
    'mortal_strike',
    'overpower',
    'breachmaker',
    'slam',
  ];
  const furyAoe = ['exec', 'whirlwind', 'red_harvest', 'bloodthirst', 'raging_gale'];
  const policies = [
    {
      spec: 'arms',
      t4: 'cmast',
      t5: 'avatar',
      t6: 'storm',
      order: armsAoe,
      opMode: 'always',
      sdAt: 0,
    },
    {
      spec: 'arms',
      t4: 'cmast',
      t5: 'avatar',
      t6: 'cm',
      order: armsAoe,
      opMode: 'always',
      sdAt: 0,
    },
    { spec: 'fury', t4: 'am', t5: 'avatar', t6: 'storm', order: furyAoe, rhAt: 80 },
    { spec: 'fury', t4: 'am', t5: 'avatar', t6: 'sang', order: furyAoe, rhAt: 80 },
  ];
  for (const policy of policies) {
    // biome-ignore lint/suspicious/noExplicitAny: plain-data policy into the typed harness.
    const runs = seeds(n, 9000).map((seed) => runFight(policy as any, scenario, seed));
    const sum = summarizeRuns(runs);
    const row = { kit, scenario: scenario.id, policy, ...sum };
    appendFileSync(out, `${JSON.stringify(row)}\n`);
    console.log(
      `${kit} aoe5 ${policyKey(policy as never)}: ${sum.mean.toFixed(1)} +/- ${sum.se.toFixed(1)}`,
    );
  }
}

if (cmd === 'worker') {
  await runWorker(args[1], args[2], Number(args[3]), Number(args[4]));
} else if (cmd === 'campaign') {
  await campaign();
} else if (cmd === 'aoe') {
  await aoe();
} else if (cmd === 'report') {
  report();
} else {
  console.log(
    'usage: npx tsx scripts/warrior_dps_probe.ts campaign|aoe|report [--kit ID] [--out DIR]',
  );
  process.exit(1);
}
