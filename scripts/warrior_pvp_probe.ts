// Warrior PvP probe: what the Battlecraft parity pass does to player-vs-player
// damage. A raid-kitted level 20 warrior (Arms, and Fury for reference)
// fights a PASSIVE level 20 player in a real Sim duel, so the WARFARE
// multiplier, armor, the duel lethal clamp and every combat rule run exactly
// as they do live. The target never fights back: this measures the attacker's
// output (time to kill and burst), the number a PvP balance question asks.
//
//   npx tsx scripts/warrior_pvp_probe.ts --kit after [--seeds 30] [--out FILE]
//
// Modes per (spec, target, seed):
//   kill     - the duel from full health until the target yields (time to kill),
//   full     - 30 sec with the target held at full health (no execute window:
//              sustained DPS, 3 and 6 sec burst, Sudden Death Early Graves).
//              Early Grave's size does not depend on the target's health, so
//              its largest hit here is also the execute-window worst case,
//              measured without the duel's 1 hp clamp cutting it short.
// Run it on this branch (`--kit after`) and on a release checkout
// (`--kit before`); both write JSONL rows the battlecraft report embeds.
// No npm alias on purpose (scripts/CLAUDE.md).
import { appendFileSync, writeFileSync } from 'node:fs';
import { BUILTIN_WORLD, ITEMS } from '../src/sim/data';
import { equipReferenceEpicKitForDev } from '../src/sim/dev/bis_gear';
import { Sim } from '../src/sim/sim';
import type { Entity, EquipSlot, PlayerClass, SimEvent, WorldContent } from '../src/sim/types';
import {
  maxWindowSum,
  meanSe,
  quantile,
  RAID_ARMOR,
  RAID_WEAPONS,
  ROW_IDS,
} from './lib/warrior_dps_core.mjs';
import { PROBE_OPEN_FIELD } from './probe_anchor';

// biome-ignore lint/suspicious/noExplicitAny: the probe drives Sim internals on purpose.
type AnySim = Sim & Record<string, any>;

const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const KIT = opt('kit', 'after');
const SEEDS = Number(opt('seeds', '30'));
const OUT = opt('out', 'docs/balance/battlecraft-dps/pvp.jsonl');

/** Passive targets: one per armor class, each in the reference epic kit for its spec. */
const TARGETS: { id: string; cls: PlayerClass; spec: string }[] = [
  { id: 'warrior_fury', cls: 'warrior', spec: 'fury' },
  { id: 'paladin_retribution', cls: 'paladin', spec: 'retribution' },
  { id: 'rogue_assassination', cls: 'rogue', spec: 'assassination' },
  { id: 'mage_frost', cls: 'mage', spec: 'frost' },
];

/** One fixed PvP rotation per spec (rows as the raid winners; Early Grave on sight). */
const ROTATIONS = {
  arms: {
    rows: { 14: ROW_IDS.cmast, 17: ROW_IDS.avatar, 20: ROW_IDS.cm },
    order: ['avatar', 'execute', 'mortal_strike', 'breachmaker', 'overpower', 'slam'],
  },
  fury: {
    rows: { 14: ROW_IDS.am, 17: ROW_IDS.avatar, 20: ROW_IDS.sang },
    order: [
      'avatar',
      'sanguine_aura',
      'execute',
      'whirlwind',
      'red_harvest',
      'bloodthirst',
      'raging_gale',
    ],
  },
} as const;

const PVP_WORLD: WorldContent = { ...BUILTIN_WORLD, camps: [], npcs: {}, groundObjects: [] };

function place(sim: AnySim, e: Entity, x: number, z: number) {
  e.pos = sim.groundPos(x, z);
  e.prevPos = { ...e.pos };
  sim.rebucket(e);
}

function setup(spec: 'arms' | 'fury', target: (typeof TARGETS)[number], seed: number) {
  const sim = new Sim({ seed, playerClass: 'warrior', noPlayer: true, world: PVP_WORLD }) as AnySim;
  const a = sim.addPlayer('warrior', 'Attacker', { autoEquip: false });
  const b = sim.addPlayer(target.cls, 'Defender', { autoEquip: false });
  sim.setPlayerLevel(20, a);
  sim.setPlayerLevel(20, b);
  const rot = ROTATIONS[spec];
  if (!sim.applyTalents({ spec, rows: rot.rows }, a)) throw new Error('attacker talents');
  sim.setSpec(target.spec, b);
  for (const [slot, id] of Object.entries({ ...RAID_ARMOR, ...RAID_WEAPONS[spec] })) {
    if (!ITEMS[id]) throw new Error(`missing item ${id}`);
    sim.addItem(id, 1, a);
    sim.equipItemToSlot(id, slot as EquipSlot, a);
  }
  equipReferenceEpicKitForDev(sim.ctx, b);
  const pa: Entity = sim.entities.get(a);
  const pb: Entity = sim.entities.get(b);
  place(sim, pa, PROBE_OPEN_FIELD.x, PROBE_OPEN_FIELD.z);
  place(sim, pb, PROBE_OPEN_FIELD.x, PROBE_OPEN_FIELD.z + 2);
  sim.tick();
  sim.duelRequest(b, a);
  sim.duelAccept(b);
  for (let i = 0; i < 20 * 5; i++) {
    sim.tick();
    if (sim.duels.get(a)?.state === 'active') break;
  }
  if (sim.duels.get(a)?.state !== 'active') throw new Error('duel never started');
  pb.hp = pb.maxHp;
  pa.resource = 0;
  pa.facing = Math.atan2(pb.pos.x - pa.pos.x, pb.pos.z - pa.pos.z);
  sim.targetEntity(b, a);
  sim.castAbility('battle_shout', a);
  sim.startAutoAttack(a);
  return { sim, a, b, pa, pb, order: rot.order };
}

type Mode = 'kill' | 'full';

function fight(spec: 'arms' | 'fury', target: (typeof TARGETS)[number], mode: Mode, seed: number) {
  const { sim, a, b, pa, pb, order } = setup(spec, target, seed);
  const seconds = mode === 'kill' ? 60 : 30;
  const pin = mode === 'full' ? 1 : null;
  const hits: { tick: number; amount: number; ability: string }[] = [];
  let ttk: number | null = null;
  for (let t = 0; t < seconds * 20; t++) {
    if (pin !== null) pb.hp = Math.max(1, Math.floor(pb.maxHp * pin));
    for (const id of order) {
      if (id === 'execute' && pb.hp >= pb.maxHp * 0.2) {
        if (!pa.auras.some((x) => x.kind === 'sudden_death')) continue;
      }
      sim.castAbility(id, a);
    }
    const events: SimEvent[] = sim.tick();
    for (const e of events) {
      if (e.type === 'damage' && e.targetId === b && e.sourceId === a && e.amount > 0) {
        hits.push({ tick: t, amount: e.amount, ability: e.ability ?? 'Auto Attack' });
      }
      if (e.type === 'duelEnd' && ttk === null) ttk = (t + 1) / 20;
    }
    if (ttk !== null) break;
  }
  const total = hits.reduce((s, h) => s + h.amount, 0);
  const graves = hits.filter((h) => h.ability === 'Early Grave');
  const span = ttk ?? seconds;
  return {
    kit: KIT,
    spec,
    target: target.id,
    mode,
    seed,
    targetMaxHp: pb.maxHp,
    targetArmor: pb.stats.armor,
    ttk,
    dps: total / span,
    burst3: maxWindowSum(hits, 60) / pb.maxHp,
    burst6: maxWindowSum(hits, 120) / pb.maxHp,
    maxHit: Math.max(0, ...hits.map((h) => h.amount)) / pb.maxHp,
    maxGrave: Math.max(0, ...graves.map((h) => h.amount)) / pb.maxHp,
    graves: graves.length,
  };
}

writeFileSync(OUT, '');
for (const spec of ['arms', 'fury'] as const) {
  for (const target of TARGETS) {
    for (const mode of ['kill', 'full'] as const) {
      const rows = [];
      for (let s = 0; s < SEEDS; s++) rows.push(fight(spec, target, mode, 7000 + s));
      for (const r of rows) appendFileSync(OUT, `${JSON.stringify(r)}\n`);
      const ttk = meanSe(rows.map((r) => r.ttk ?? Number.NaN).filter(Number.isFinite));
      const dps = meanSe(rows.map((r) => r.dps));
      console.log(
        `${KIT} ${spec} vs ${target.id} ${mode}: dps ${dps.mean.toFixed(1)} ttk ${ttk.n ? ttk.mean.toFixed(1) : '-'} ` +
          `burst3 p95 ${(
            quantile(
              rows.map((r) => r.burst3),
              0.95,
            ) * 100
          ).toFixed(1)}% maxGrave ${(Math.max(...rows.map((r) => r.maxGrave)) * 100).toFixed(1)}%`,
      );
    }
  }
}
