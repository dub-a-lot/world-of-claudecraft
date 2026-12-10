// Pure half of the warrior raid DPS probe (scripts/warrior_dps_probe.ts):
// the fixed fight setup (gear, rows, scenarios), the rotation search space,
// the statistics, and the markdown report renderer. Nothing here imports the
// sim, so tests/warrior_dps_core.test.ts loads it directly.
//
// A POLICY is plain data: the three talent-row picks that matter for a raid
// (levels 14, 17, 20) plus an ordered list of priority TOKENS and the few
// thresholds the tokens read. The sim half turns a policy into per-tick cast
// attempts; the sim's own GCD, cost, cooldown and charge gates decide what
// actually fires, exactly like a player mashing a priority macro.

/** The reference raid kit both specs wear (the reporting player's own set). */
export const RAID_ARMOR = Object.freeze({
  feet: 'crucible_str_mail_feet',
  legs: 'vanguard_warrior_fury_legs',
  neck: 'vanguard_pendant_of_might',
  chest: 'vanguard_warrior_fury_chest',
  ring1: 'vanguard_band_of_might',
  ring2: 'vanguard_band_of_might',
  waist: 'crucible_str_mail_waist',
  gloves: 'vanguard_warrior_fury_gloves',
  helmet: 'vanguard_warrior_fury_helmet',
  trinket: 'medallion_of_defiance',
  shoulder: 'vanguard_warrior_fury_shoulder',
});

/** Arms swings one two-hander; Fury adds the offhand one-hander. */
export const RAID_WEAPONS = Object.freeze({
  arms: Object.freeze({ mainhand: 'varkhul_forgebreaker' }),
  fury: Object.freeze({ mainhand: 'varkhul_forgebreaker', offhand: 'kingsbane_last_oath' }),
});

/** Short row keys used in policies, mapped to the live warrior row option ids. */
export const ROW_IDS = Object.freeze({
  am: 'war_row_anger_management',
  cmast: 'war_row_blood_offering',
  rhythm: 'war_row_battle_rhythm',
  reck: 'war_row_recklessness',
  avatar: 'war_row_avatar',
  bloodbath: 'war_row_bloodbath',
  cm: 'war_row_colossal_might',
  storm: 'war_row_bladestorm',
  sang: 'war_row_sanguine_aura',
});

/** Display names for the row keys (English, report only). */
export const ROW_NAMES = Object.freeze({
  am: 'Anger Management',
  cmast: 'Combat Mastery',
  rhythm: 'Battle Rhythm',
  reck: 'Recklessness',
  avatar: 'Avatar',
  bloodbath: 'Bloodbath',
  cm: 'Colossal Might',
  storm: 'Bladestorm',
  sang: 'Sanguine Aura',
});

/** Display names for the priority tokens (English, report only). */
export const TOKEN_NAMES = Object.freeze({
  overpower: 'Redhand',
  breachmaker: 'Breachmaker',
  mortal_strike: 'Maiming Strike',
  slam: 'Brute Swing',
  exec: 'Early Grave (execute phase)',
  sd: 'Early Grave (Sudden Death)',
  cleave: 'Reaping Arc',
  raging_gale: 'Twinstrike',
  red_harvest: 'Red Harvest',
  bloodthirst: 'Bloodletting',
  whirlwind: 'Bladed Gyre',
  leap: 'Vaulting Charge',
});

/** Nythraxis (normal) melee: raw swing range and cadence used by the tanking scenario. */
export const NYTHRAXIS_SWING = Object.freeze({
  min: 257,
  max: 402,
  intervalTicks: 52,
  offsetTicks: 25,
});

/**
 * The four parity scenarios plus the unbuffed reference. Every one is a
 * 120 sec single-target fight on an inert boss-armored dummy whose last 20%
 * of the fight runs below 20% health (the execute window).
 */
export const SCENARIOS = Object.freeze([
  Object.freeze({
    id: 'normal',
    label: 'Normal (lvl 20), raid buffs',
    targetLevel: 20,
    buffs: true,
    tanking: false,
  }),
  Object.freeze({
    id: 'normal_tank',
    label: 'Normal (lvl 20), raid buffs, tanking',
    targetLevel: 20,
    buffs: true,
    tanking: true,
  }),
  Object.freeze({
    id: 'heroic',
    label: 'Heroic (lvl 22), raid buffs',
    targetLevel: 22,
    buffs: true,
    tanking: false,
  }),
  Object.freeze({
    id: 'heroic_tank',
    label: 'Heroic (lvl 22), raid buffs, tanking',
    targetLevel: 22,
    buffs: true,
    tanking: true,
  }),
  Object.freeze({
    id: 'normal_unbuffed',
    label: 'Normal (lvl 20), no raid buffs',
    targetLevel: 20,
    buffs: false,
    tanking: false,
  }),
]);

export const FIGHT_SECONDS = 120;
/** The execute window opens at this fraction of the fight. */
export const EXECUTE_PHASE_AT = 0.8;

/** Deterministic Nythraxis swing roll for tick i (no sim rng is drawn). */
export function tankSwingRaw(tick) {
  const span = NYTHRAXIS_SWING.max - NYTHRAXIS_SWING.min + 1;
  return NYTHRAXIS_SWING.min + ((tick * 7919) % span);
}

/** True on the ticks the boss swings at the tanking player. */
export function isTankSwingTick(tick) {
  return tick % NYTHRAXIS_SWING.intervalTicks === NYTHRAXIS_SWING.offsetTicks;
}

/** A stable identity string for a policy (used to join stages and pick winners). */
export function policyKey(policy) {
  const parts = [policy.spec, policy.t4, policy.t5, policy.t6, policy.order.join('>')];
  for (const k of ['opMode', 'rhAt', 'sdAt']) {
    if (policy[k] !== undefined) parts.push(`${k}=${policy[k]}`);
  }
  return parts.join('|');
}

function permutations(items) {
  if (items.length <= 1) return [items.slice()];
  const out = [];
  items.forEach((item, i) => {
    const rest = items.slice(0, i).concat(items.slice(i + 1));
    for (const tail of permutations(rest)) out.push([item, ...tail]);
  });
  return out;
}

/**
 * The Arms search space. The core four GCD buttons are tried in every order
 * (Breachmaker in the top two), Early Grave rides either ahead of them
 * (execute phase and Sudden Death) or behind them, Redhand is tried with and
 * without the empower-cap hold, and Early Grave is pressed either at any rage
 * or only once 30 rage is banked for its extra-rage conversion (`sdAt`).
 * Every row-14/17/20 combination that matters for single target is crossed in.
 */
export function armsPolicies() {
  const core = ['overpower', 'mortal_strike', 'slam', 'breachmaker'];
  const coreOrders = permutations(core).filter((o) => o.indexOf('breachmaker') <= 1);
  const out = [];
  for (const t4 of ['am', 'cmast', 'rhythm']) {
    for (const t5 of ['avatar', 'reck']) {
      for (const t6 of ['cm', 'sang', 'storm']) {
        for (const coreOrder of coreOrders) {
          for (const execFirst of [true, false]) {
            const order = execFirst ? ['exec', 'sd', ...coreOrder] : [...coreOrder, 'sd', 'exec'];
            for (const opMode of ['capStacks', 'always']) {
              for (const sdAt of [0, 30]) {
                out.push({ spec: 'arms', t4, t5, t6, order, opMode, sdAt });
              }
            }
          }
        }
      }
    }
  }
  return out;
}

/**
 * The Fury search space: the same rows, the core builders in every order,
 * Red Harvest at three rage floors and at three priority slots.
 */
export function furyPolicies() {
  const core = ['raging_gale', 'bloodthirst', 'whirlwind'];
  const out = [];
  for (const t4 of ['am', 'cmast', 'rhythm']) {
    for (const t5 of ['avatar', 'reck']) {
      for (const t6 of ['cm', 'sang', 'storm']) {
        for (const coreOrder of permutations(core)) {
          for (let slot = 0; slot <= 2; slot++) {
            for (const rhAt of [80, 90]) {
              const order = [...coreOrder];
              order.splice(slot, 0, 'red_harvest');
              out.push({ spec: 'fury', t4, t5, t6, order: ['exec', ...order, 'leap'], rhAt });
            }
          }
        }
      }
    }
  }
  return out;
}

/** Mean, sample standard deviation and standard error of the mean. */
export function meanSe(values) {
  const n = values.length;
  if (n === 0) return { n: 0, mean: 0, sd: 0, se: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  return { n, mean, sd, se: sd / Math.sqrt(n) };
}

/** Average a list of {key: number} records key by key (missing keys count as 0). */
export function averageRecords(records) {
  const out = {};
  if (records.length === 0) return out;
  for (const r of records) for (const [k, v] of Object.entries(r)) out[k] = (out[k] ?? 0) + v;
  for (const k of Object.keys(out)) out[k] /= records.length;
  return out;
}

/**
 * Summarize per-seed fight results for one (kit, scenario, policy) cell.
 * `runs` are { dps, bySource, casts, endRage, idleGcd } records.
 */
export function summarizeRuns(runs) {
  const stats = meanSe(runs.map((r) => r.dps));
  return {
    ...stats,
    bySource: averageRecords(runs.map((r) => r.bySource)),
    casts: averageRecords(runs.map((r) => r.casts)),
    endRage: meanSe(runs.map((r) => r.endRage)).mean,
    idleGcd: meanSe(runs.map((r) => r.idleGcd)).mean,
  };
}

/** The k best rows by mean DPS (stable on ties by policy key). */
export function topK(rows, k) {
  return rows
    .slice()
    .sort((a, b) => b.mean - a.mean || (policyKey(a.policy) < policyKey(b.policy) ? -1 : 1))
    .slice(0, k);
}

/**
 * The largest total of `amount` landing inside any `windowTicks`-long span.
 * `hits` are { tick, amount } in any order (the PvP burst measure).
 */
export function maxWindowSum(hits, windowTicks) {
  const sorted = hits.slice().sort((a, b) => a.tick - b.tick);
  let best = 0;
  let sum = 0;
  let lo = 0;
  for (let hi = 0; hi < sorted.length; hi++) {
    sum += sorted[hi].amount;
    while (sorted[hi].tick - sorted[lo].tick >= windowTicks) sum -= sorted[lo++].amount;
    if (sum > best) best = sum;
  }
  return best;
}

/** Linear-interpolated quantile (q in 0..1) of a list of numbers. */
export function quantile(values, q) {
  if (values.length === 0) return 0;
  const v = values.slice().sort((a, b) => a - b);
  const pos = (v.length - 1) * q;
  const i = Math.floor(pos);
  return i + 1 < v.length ? v[i] + (v[i + 1] - v[i]) * (pos - i) : v[i];
}

/** Arms as a fraction of Fury, with the standard error of the ratio (delta method). */
export function parityRatio(arms, fury) {
  const r = arms.mean / fury.mean;
  const rel = Math.sqrt((arms.se / arms.mean) ** 2 + (fury.se / fury.mean) ** 2);
  return { ratio: r, se: r * rel };
}

export function describePolicy(policy) {
  const rows = [ROW_NAMES[policy.t4], ROW_NAMES[policy.t5], ROW_NAMES[policy.t6]].join(' / ');
  const prio = policy.order
    .map((t) => {
      let name = TOKEN_NAMES[t] ?? t;
      if (t === 'overpower' && policy.opMode === 'capStacks') name += ' (hold at 2 empowers)';
      if (t === 'red_harvest' && policy.rhAt !== undefined) name += ` (at ${policy.rhAt} rage)`;
      if ((t === 'sd' || t === 'exec') && policy.sdAt) name += ` (at ${policy.sdAt}+ rage)`;
      return name;
    })
    .join(' > ');
  return { rows, prio };
}

const fmt = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : 'n/a');
const pct = (x, d = 1) => `${(x * 100).toFixed(d)}%`;

function table(header, rows) {
  const lines = [
    `| ${header.join(' | ')} |`,
    `|${header.map((_, i) => (i === 0 ? '---' : '---:')).join('|')}|`,
  ];
  for (const r of rows) lines.push(`| ${r.join(' | ')} |`);
  return lines.join('\n');
}

function breakdownTable(cells, labels) {
  const sources = new Set();
  for (const c of cells) for (const k of Object.keys(c.bySource)) sources.add(k);
  const ordered = [...sources].sort(
    (a, b) =>
      Math.max(...cells.map((c) => c.bySource[b] ?? 0)) -
      Math.max(...cells.map((c) => c.bySource[a] ?? 0)),
  );
  return table(
    ['Source', ...labels],
    ordered.map((s) => [s, ...cells.map((c) => fmt((c.bySource[s] ?? 0) / FIGHT_SECONDS))]),
  );
}

function castsTable(cells, labels) {
  const ids = new Set();
  for (const c of cells) for (const k of Object.keys(c.casts)) ids.add(k);
  return table(
    ['Cast', ...labels],
    [...ids].sort().map((id) => [id, ...cells.map((c) => fmt(c.casts[id] ?? 0))]),
  );
}

/** A text bar for the parity chart (40 columns at 100%). */
export function parityBar(ratio) {
  const width = 40;
  const filled = Math.max(0, Math.min(width + 10, Math.round(ratio * width)));
  return `${'#'.repeat(Math.min(filled, width))}${filled > width ? '+'.repeat(filled - width) : ''}`;
}

/**
 * Fold PvP probe rows (scripts/warrior_pvp_probe.ts) into one summary per
 * (kit, spec, target, mode): mean time to kill, mean DPS, the 95th
 * percentile 3 sec burst and the largest Early Grave, both as a share of the
 * target's maximum health.
 */
export function summarizePvp(rows) {
  const groups = new Map();
  for (const r of rows) {
    const k = [r.kit, r.spec, r.target, r.mode].join('|');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  return [...groups.values()].map((g) => {
    const ttks = g.map((r) => r.ttk).filter((t) => t !== null && Number.isFinite(t));
    return {
      kit: g[0].kit,
      spec: g[0].spec,
      target: g[0].target,
      mode: g[0].mode,
      seeds: g.length,
      ttk: ttks.length ? meanSe(ttks) : null,
      dps: meanSe(g.map((r) => r.dps)),
      burst3P95: quantile(
        g.map((r) => r.burst3),
        0.95,
      ),
      maxGrave: Math.max(0, ...g.map((r) => r.maxGrave)),
      graveP95: quantile(
        g.map((r) => r.maxGrave),
        0.95,
      ),
    };
  });
}

/** Markdown for the PvP section: before against after, per spec and target. */
export function renderPvpSection(rows, kits = ['before', 'after']) {
  const sum = summarizePvp(rows);
  const get = (kit, spec, target, mode) =>
    sum.find((x) => x.kit === kit && x.spec === spec && x.target === target && x.mode === mode);
  const targets = [...new Set(sum.map((x) => x.target))];
  const out = ['## PvP check (duel against a passive level 20 player)', ''];
  out.push(
    "The raid-kitted warrior duels a passive level 20 player wearing the reference epic kit for its spec (`equipReferenceEpicKitForDev`), through the real duel path (WARFARE multiplier, armor, the 1 hp duel clamp). `kill` runs from full health until the target yields; `full` holds the target at full health for 30 sec, so every Early Grave there is a Sudden Death cast and its size is the worst case at any health. Burst and Early Grave are shares of the target's maximum health.",
  );
  out.push('');
  const rowsOut = [];
  for (const spec of ['arms', 'fury']) {
    for (const target of targets) {
      const cells = [];
      for (const kit of kits) {
        const k = get(kit, spec, target, 'kill');
        const f = get(kit, spec, target, 'full');
        cells.push(
          k?.ttk ? `${fmt(k.ttk.mean)} s` : 'n/a',
          f ? pct(f.burst3P95, 0) : 'n/a',
          f ? pct(f.maxGrave, 0) : 'n/a',
        );
      }
      rowsOut.push([spec === 'arms' ? 'Arms' : 'Fury', target, ...cells]);
    }
  }
  const header = ['Spec', 'Target'];
  for (const kit of kits)
    header.push(`${kit} time to kill`, `${kit} 3 sec burst p95`, `${kit} largest Early Grave`);
  out.push(table(header, rowsOut));
  out.push('');
  return out.join('\n');
}

/** Markdown for the AoE section: fixed AoE rotations on five dummies. */
export function renderAoeSection(rows) {
  const out = ['## AoE check (five packed dummies, raid buffs, normal)', ''];
  out.push(
    'Fixed AoE rotations (Sweeping Strikes and Reaping Arc for Arms, Bladed Gyre for Fury) on five dummies, so the single-target change can be seen not to push Arms past Fury on packs.',
  );
  out.push('');
  out.push(
    table(
      ['Kit', 'Spec', 'Rows 14 / 17 / 20', 'DPS (all targets)'],
      rows.map((r) => [
        r.kit,
        r.policy.spec === 'arms' ? 'Arms' : 'Fury',
        describePolicy(r.policy).rows,
        `${fmt(r.mean)} +/- ${fmt(r.se)}`,
      ]),
    ),
  );
  out.push('');
  return out.join('\n');
}

/**
 * Render the campaign report. `campaign` carries:
 *  - meta: { generatedBy, totalRuns, totalFights, commitBefore?, commitAfter? }
 *  - kits: [{ id, label, finals: { [scenarioId]: { arms, fury } } }] where each
 *    final is a summarized top-1 cell (summarizeRuns output plus `policy`)
 *  - stages: [{ kit, scenario, spec, stage, policies, seeds, runs }]
 *  - ablation: [{ label, finals: { [scenarioId]: armsCell } }]
 *  - leaderboards: { [kitId]: { [scenarioId]: { arms: rows, fury: rows } } }
 *  - extra: markdown sections appended verbatim (PvP, AoE, notes)
 */
export function renderReport(campaign) {
  const out = [];
  const { meta, kits, stages, ablation, leaderboards } = campaign;
  out.push('# Battlecraft vs Bloodrush raid DPS campaign');
  out.push('');
  out.push(
    `Generated by \`${meta.generatedBy}\` from \`runs.jsonl.gz\` in this folder. Do not hand-edit.`,
  );
  out.push('');
  out.push(
    `Total simulated fights: **${meta.totalFights.toLocaleString('en-US')}** (${meta.totalCells.toLocaleString('en-US')} configuration cells across ${kits.length} kits and ${SCENARIOS.length} scenarios).`,
  );
  out.push('');
  out.push('## Method');
  out.push('');
  out.push(
    [
      `Every fight runs the real deterministic \`Sim\` for ${FIGHT_SECONDS} sec (20 Hz) with every world entity removed except the player and an inert training dummy carrying Nythraxis armor (\`armorPerLevel x (level - 1)\`).`,
      `The last ${pct(1 - EXECUTE_PHASE_AT, 0)} of the fight runs with the dummy under 20% health (the execute window).`,
      'Raid buffs are the ones that apply in practice: Iron Bellow (+10% AP), two +5% all-attribute auras (banner and druid), +40 AP (paladin) and Requital Aura (22 Holy per landed melee swing).',
      'The tanking scenarios add the Nythraxis normal swing (257 to 402 raw, armor mitigated, every 2.6 sec) so the warrior earns rage from damage taken; health is refilled so nobody dies.',
      "Rotations are priority lists the sim attempts every tick; the sim's own GCD, cost, cooldown and charge gates decide what fires.",
      'Search: stage 1 runs every policy in the search space at 2 seeds; stage 2 reruns the top 25 per spec and scenario at 40 fresh seeds; the reported number is the stage 2 winner. Mean is over seeds, SE is the standard error of that mean. Ablation kits revert one change in-process and re-score the same 25 finalists at 40 seeds.',
    ].join(' '),
  );
  out.push('');
  out.push(
    'Gear (both specs): ' +
      Object.values(RAID_ARMOR).join(', ') +
      '. Arms: `varkhul_forgebreaker`. Fury: `varkhul_forgebreaker` + offhand `kingsbane_last_oath`.',
  );
  out.push('');

  out.push('## Headline: Arms as a share of Fury');
  out.push('');
  for (const kit of kits) {
    out.push(`### ${kit.label}`);
    out.push('');
    const rows = SCENARIOS.filter((s) => kit.finals[s.id]).map((s) => {
      const { arms, fury } = kit.finals[s.id];
      const pr = parityRatio(arms, fury);
      return [
        s.label,
        `${fmt(arms.mean)} +/- ${fmt(arms.se)}`,
        `${fmt(fury.mean)} +/- ${fmt(fury.se)}`,
        `${pct(pr.ratio)} +/- ${pct(pr.se)}`,
        `\`${parityBar(pr.ratio)}\``,
      ];
    });
    out.push(table(['Scenario', 'Arms DPS', 'Fury DPS', 'Arms / Fury', '0 to 100%'], rows));
    out.push('');
  }

  if (ablation?.length) {
    out.push('## Ablation (Arms, best rotation per row, 40 seeds)');
    out.push('');
    out.push(
      'The first row is the shipped change set; every other row reverts ONE change and shows the Arms DPS it costs (delta against the first row).',
    );
    out.push('');
    const base = ablation[0];
    const sids = SCENARIOS.filter((s) => base.finals[s.id]).map((s) => s.id);
    out.push(
      table(
        ['Kit', ...sids.map((id) => SCENARIOS.find((s) => s.id === id).label)],
        ablation.map((a, i) => [
          a.label,
          ...sids.map((id) => {
            const c = a.finals[id];
            if (!c) return 'n/a';
            const delta =
              i === 0
                ? ''
                : ` (${c.mean - base.finals[id].mean >= 0 ? '+' : ''}${fmt(c.mean - base.finals[id].mean)})`;
            return `${fmt(c.mean)} +/- ${fmt(c.se)}${delta}`;
          }),
        ]),
      ),
    );
    out.push('');
  }

  out.push('## Winning rotations');
  out.push('');
  for (const kit of kits) {
    out.push(`### ${kit.label}`);
    out.push('');
    const rows = [];
    for (const s of SCENARIOS) {
      const f = kit.finals[s.id];
      if (!f) continue;
      for (const spec of ['arms', 'fury']) {
        const d = describePolicy(f[spec].policy);
        rows.push([
          s.label,
          spec === 'arms' ? 'Arms' : 'Fury',
          d.rows,
          d.prio,
          fmt(f[spec].endRage, 0),
          fmt(f[spec].idleGcd),
        ]);
      }
    }
    out.push(
      table(
        ['Scenario', 'Spec', 'Rows 14 / 17 / 20', 'Priority', 'Rage left', 'Idle GCD sec'],
        rows,
      ),
    );
    out.push('');
  }

  out.push('## Damage by source (DPS, stage 2 winners)');
  out.push('');
  for (const s of SCENARIOS) {
    const cells = [];
    const labels = [];
    for (const kit of kits) {
      const f = kit.finals[s.id];
      if (!f) continue;
      cells.push(f.arms, f.fury);
      labels.push(`${kit.id} Arms`, `${kit.id} Fury`);
    }
    if (!cells.length) continue;
    out.push(`### ${s.label}`);
    out.push('');
    out.push(breakdownTable(cells, labels));
    out.push('');
    out.push(castsTable(cells, labels));
    out.push('');
  }

  out.push('## Leaderboards (stage 2, top 10)');
  out.push('');
  for (const kit of kits) {
    for (const s of SCENARIOS) {
      const lb = leaderboards?.[kit.id]?.[s.id];
      if (!lb) continue;
      out.push(`### ${kit.label}: ${s.label}`);
      out.push('');
      for (const spec of ['arms', 'fury']) {
        const rows = (lb[spec] ?? []).slice(0, 10).map((r, i) => {
          const d = describePolicy(r.policy);
          return [String(i + 1), `${fmt(r.mean)} +/- ${fmt(r.se)}`, d.rows, d.prio];
        });
        out.push(`${spec === 'arms' ? 'Arms' : 'Fury'}:`);
        out.push('');
        out.push(table(['#', 'DPS', 'Rows', 'Priority'], rows));
        out.push('');
      }
    }
  }

  out.push('## Every configuration tested');
  out.push('');
  out.push(
    table(
      ['Kit', 'Scenario', 'Spec', 'Stage', 'Policies', 'Seeds each', 'Fights'],
      stages.map((st) => [
        st.kit,
        st.scenario,
        st.spec,
        String(st.stage),
        String(st.policies),
        String(st.seeds),
        String(st.runs),
      ]),
    ),
  );
  out.push('');
  out.push(
    'The full per-configuration results (every policy, mean, SE, damage by source, casts) are in `runs.jsonl.gz` (gzipped), one JSON object per line.',
  );
  out.push('');
  if (campaign.extra) out.push(campaign.extra);
  return `${out.join('\n').trimEnd()}\n`;
}
