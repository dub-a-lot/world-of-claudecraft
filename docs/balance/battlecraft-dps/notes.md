## What changed and why

Before this pass, Battlecraft (Arms) finished a buffed single-target raid fight at about three quarters of Bloodrush (Fury) DPS. The breakdown showed why: Arms was GCD-bound with rage to spare (about 90 rage left at the end of the fight and almost no idle GCD time), and its only rage sink with no cooldown, Early Grave, was a flat 60 to 75 damage that ignored weapon and Attack Power. So the execute window and every Sudden Death proc were close to dead value, and Master Armorer at 10% was the smallest spec mastery in the class.

The shipped change set, smallest found that reaches parity:

1. **Master Armorer** 10% to 25% (all damage while wielding a two-hander).
2. **Early Grave** is now a weapon strike plus 40. While the target is below 20% health it also spends up to 30 more rage at 15 damage per point (the classic Execute rage conversion with the later 30-rage cap). The rage is spent even on a miss, as the cost is.
3. **Sudden Death** procs at 15% (was 10%) from auto-attacks AND landed weapon-damage abilities other than Early Grave (was auto-attacks only). The free Early Grave it grants converts no extra rage on a target above 20% health.

Provenance, for maintainer sign-off: these are classic-era SHAPES, not classic numbers. The per-rage conversion is the classic Execute mechanic, but 15 per point is the level 60 rank's figure (the level 24 rank converted 3 per point) and the 30-rage cap and weapon-damage base are later-expansion rules. Sudden Death as a melee-hit proc is a later-expansion talent. Master Armorer's 25% is tuned against this campaign, not taken from a classic formula. Every number here is the smallest found by the sweeps that reaches parity.

Result of the full campaign (40 seeds per finalist): Arms reaches 96.4% of Fury on normal, 99.7% on heroic and 97.0% on heroic while tanking. Normal while tanking lands at 93.8%, outside the 3% band: Fury turns the rage from damage taken into more Red Harvest and Twinstrike casts, while Arms is already near its GCD limit and gains less (Fury +23 DPS from tanking, Arms +12). The bumps that would close it (20 per rage, a 45-rage cap, a bigger weapon bonus) were not measured to completion; the result was accepted as is for now, and normal tanking is the configuration to revisit. Unbuffed normal lands at 103.0%.

Fury, Protection and no-spec warriors are untouched: the new Early Grave is resolved for Arms only (`ARMS_EARLY_GRAVE_EFFECTS` in `src/sim/content/classes.ts`, explained on the Arms tooltip by a spec note), and every other spec keeps the shared flat 60 to 75 strike (for Fury, the free strike that mints 20 rage). The parity goldens for every existing scenario are byte-identical, which pins that. The Sudden Death chance (10% to 15%, and rolling from weapon strikes) is a sim constant, so it has no ablation row; its share was measured in the exploration sweeps.

## Candidate designs ruled out (exploration sweeps, 6 to 10 seeds, normal buffed)

| Lever tried alone or as a package | Arms DPS change or result | Why not shipped |
|---|---|---|
| Let Arms use Reaver Strike (on-next-swing) | 0 or negative | The swing it replaces stops earning rage (the classic on-next-swing trap) |
| Master Armorer 20% alone | +23 | Not enough alone; kept as part of the package at 25% |
| Brute Swing at full weapon damage | +19 | Brute Swing is already low priority; does not fix the idle rage |
| Early Grave weapon strike +60 alone | +4 | Only lives in the execute window |
| Maiming Strike bonus +100 | +8 | Small; moves Arms further onto one button |
| New off-GCD rage spender (30 rage, 3 sec cooldown, weapon damage) | +22 normal, +45 tanking | Reached 99% / 101% with mastery 22%, but a new ability carries an icon, VFX, animation, SFX and render-contract footprint out of proportion to a balance fix |
| Package as drafted, conversion at ANY target health, 10 per rage | 100% / 99% of Fury | PvP: a Sudden Death Early Grave could take 64% of a warrior and all of a frost mage from full health |
| Sudden Death from autos only (with mastery 25%, 20%) | 345 / 360 (95% / 94%) | Short of parity |
| Gated conversion, 10 per rage | 94% / 93% normal | Short of parity at normal |
| Gated conversion, Master Armorer 30% | 98% / 96% / 105% / 101% | Raises every Arms hit, so PvP time to kill drops further (8.0 sec on a warrior) |
| **Gated conversion, 15 per rage (shipped)** | 96% / 94% / 100% / 97% in the full campaign (97% / 97% / 103% / 99% in the spot check, measured while Fury still shared the new Early Grave) | Only the below-20% finisher grows, the classic Execute shape |

## The PvP decision

The first draft let the free Sudden Death Early Grave convert rage at any target health. The PvP probe (`scripts/warrior_pvp_probe.ts`) showed that turns a full rage bar into a near one-shot on players: the largest Early Grave reached 64% of a Fury warrior's health and 100% of a frost mage's, and Arms killed a passive warrior in 7.5 sec against Fury's 9.4 sec (11.3 sec before). Gating the conversion to the execute window brought the largest Early Grave back to about 31% of a warrior's health and the time to kill to 8.2 sec in the full 40-seed run (8.7 sec in the spot check), and raising the in-window conversion to 15 per rage recovered the raid parity the gate cost without changing the PvP numbers (in a duel that bigger finisher almost always lands as the last blow). The full before and after PvP table is above.

Residual, stated plainly: a critical free Early Grave on a cloth target at full health still reaches about two thirds of its health with this raid kit (raid weapon, crit, 25% mastery, Avatar). That is a property of a raid two-hander crit under Avatar more than of Early Grave, and is the number to watch if PvP reports come in.

## Out of scope, noted for a follow-up

The Arms Vanguard set bonuses key off Onrush, which a single-target raid rotation never presses, so they are dead in raids for Arms. Not touched here.

## Reproduce

```bash
npx tsx scripts/warrior_dps_probe.ts campaign --kit after --out docs/balance/battlecraft-dps
```

The "before" kit is the same command with `--kit before`, run on a checkout of the release branch with these probe scripts copied in. Ablations add `--patches <id> --specs arms --finalists-from after`. PvP: `npx tsx scripts/warrior_pvp_probe.ts --kit after`. AoE: `npx tsx scripts/warrior_dps_probe.ts aoe --kit after`. The campaign appends to a plain `runs.jsonl`; the committed copy is that file gzipped (`gzip -9n runs.jsonl`), which `report` reads when the plain file is absent. Then `npx tsx scripts/warrior_dps_probe.ts report`.
