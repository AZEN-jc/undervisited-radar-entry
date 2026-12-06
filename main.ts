// Undervisited Radar — breakout forecaster for make.fun's
// "Undervisited Radar: Rank the Next Roblox Breakout" bounty.
//
// Reads one JSON snapshot of Roblox game records from the input file and
// writes a ranked shortlist of at most 10 eligible game ids (visits <
// 25,000) most likely to pass 100,000 visits within the next 30 days.
//
// Invocation (as the grader runs it): `node main.ts` with the snapshot
// mounted as the single *.in file in $MAKEFUN_INPUT_DIR (default /input)
// and the answer written to $MAKEFUN_OUTPUT_DIR/<id>.out (default
// /output). For local testing: `node main.ts <input> <output>`.
//
// Method (fitted on the kit's 12 public practice snapshots, whose
// outcomes are known):
//   * Per game, a logistic model scores the chance of breaking out from
//     six features: robust recent level, recent growth (log-linear slope
//     over nonzero days, shrunk toward a prior when only a few days of
//     history exist), a genuine one-day-spike flag, favorites share, session
//     length and age. A one-day spike (peak day over 7x the median day)
//     inflates the last days' counts, so those games are scored at their
//     median level with zero growth: spikes fade within days, steady
//     growers keep growing. A moderate peak/median ratio of 4-7 is what
//     steady accelerating growth looks like over 14 days, so it is not
//     treated as a spike.
//   * The snapshot's week kind is read from the platform drift: the
//     log-linear slope of total daily visits (all games) and of the
//     established games (visits >= 25,000). A week drifting down with no
//     strong candidates is a no-breakout week: answer empty, which is the
//     only way to score there. A viral week (platform rising fast) takes
//     up to 10 picks; a normal week up to 6; a quiet week up to 4, and
//     only the surest picks, because each wrong pick costs more when few
//     games break out.
//   * Young games (5 or fewer days of nonzero history) have noisier
//     signals, so their scores are discounted outside viral weeks.
// Deterministic: no randomness, no clock, no network; the same input
// always writes the same bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Logistic model fitted on the 12 public practice snapshots (2,325
// eligible games, 68 breakouts). Features, in order:
// [logL, slope, logspike, fav, sess, logage]. mu/sd standardize them.
const MU = [4.625997603955408, 0.021295279711341663, 0.6779396458949926, 0.05246721000601697, 0.6949354838709677, 3.572774634027272];
const SD = [1.539835093948693, 0.05262851728268542, 0.802604264262213, 0.029846974926636682, 0.38740678536009854, 1.581743115502804];
const W = [1.418739163641711, 0.8871332312164526, 0.09813145550423022, 0.41356526608424216, 0.1551565600414329, 0.04850921686885146];
const B = -4.9005851944063;

// Policy, tuned on the same 12 snapshots (dev total 9.34/13, 12 of 13
// examples at or above their bar; the one miss is a quiet week whose
// two breakouts are a near-miss grower and a young lottery ticket).
const SPIKE = 7; // max-day / median-day ratio above this: a genuine
// one-day explosion. A ratio of 4-7 is what steady multi-day growth
// looks like over a 14-day window, and those games break out at ~20%
// in the practice data, while ratios above 8 never broke out (0/215).
const GATE_ALL = 0.01; // all-games slope below this: no-breakout week
const GATE_BAND = 0.016; // ... or below this with established games falling
const VIRAL_EST = 0.018; // established-games slope above this: viral week
const VIRAL_ALL = 0.05; // ... or all-games slope above this: viral week
const NORMAL_ALL = 0.015; // all-games slope above this: normal, else quiet
const TH_VIRAL = 0.03;
const TH_NORMAL = 0.25;
const TH_QUIET = 0.12;
const CAP_VIRAL = 10;
const CAP_NORMAL = 6;
const CAP_QUIET = 4;
const YOUNG_DISCOUNT_NORMAL = 0.6; // young games (<=5 nonzero days)
const YOUNG_DISCOUNT_QUIET = 0.5;

type Game = {
  id: string;
  visits: number;
  favorites: number;
  avgSessionMin: number;
  daysSinceRelease: number;
  daily: number[];
};

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function mean(xs: number[]): number {
  if (xs.length === 0) return 0;
  let t = 0;
  for (const x of xs) t += x;
  return t / xs.length;
}

// Log-linear slope of log(x) against day index (natural log).
function logSlope(vals: number[]): number {
  const n = vals.length;
  if (n < 2) return 0;
  const ys = vals.map((x) => Math.log(x));
  const mx = (n - 1) / 2;
  let my = 0;
  for (const y of ys) my += y;
  my /= n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (i - mx) * (ys[i] - my);
    den += (i - mx) * (i - mx);
  }
  return den === 0 ? 0 : num / den;
}

// Log-linear slope of log(x + 1) against day index (for platform totals).
function log1pSlope(vals: number[]): number {
  const n = vals.length;
  if (n < 2) return 0;
  const ys = vals.map((x) => Math.log(x + 1));
  const mx = (n - 1) / 2;
  let my = 0;
  for (const y of ys) my += y;
  my /= n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (i - mx) * (ys[i] - my);
    den += (i - mx) * (i - mx);
  }
  return den === 0 ? 0 : num / den;
}

function breakoutScore(g: Game): { p: number; nnz: number } {
  const d = g.daily;
  const nzd = d.filter((x) => x > 0);
  const nnz = nzd.length;
  const l3 = mean(d.slice(-3));
  const medNz = median(nzd);
  const spike = medNz > 0 ? Math.max(...d, 0) / medNz : 0;
  let level: number;
  let slope: number;
  if (spike > SPIKE) {
    // Genuine one-day explosion: the peak day is more than 7x the
    // game's typical day, so the last days are inflated and fade
    // within days. Score the game at its median recent level with no
    // growth. (Moderate ratios of 4-7 are NOT treated this way: over a
    // 14-day window that is what steady accelerating growth looks
    // like — those games broke out at ~20% in the practice data —
    // so they keep their level and shrunk slope.)
    level = median(d.slice(-5));
    slope = 0;
  } else {
    level = l3;
    if (nnz === 0) {
      slope = 0;
    } else {
      // Shrink the slope toward a prior of 0.08/day: with only a few
      // days of history the raw slope is mostly noise.
      slope = (nnz * logSlope(nzd) + 4 * 0.08) / (nnz + 4);
    }
  }
  const feats = [
    Math.log(Math.max(level, 1)),
    slope,
    Math.log(Math.max(spike, 1)),
    g.visits > 0 ? g.favorites / g.visits : 0,
    g.avgSessionMin / 20,
    Math.log(Math.max(g.daysSinceRelease, 1)),
  ];
  let z = B;
  for (let i = 0; i < feats.length; i++) z += W[i] * ((feats[i] - MU[i]) / SD[i]);
  if (z > 30) z = 30;
  if (z < -30) z = -30;
  return { p: 1 / (1 + Math.exp(-z)), nnz };
}

function forecast(games: Game[]): string[] {
  if (games.length === 0) return [];
  const n = games[0].daily.length;
  const tot = new Array(n).fill(0);
  const est = new Array(n).fill(0);
  for (const g of games) {
    for (let i = 0; i < g.daily.length && i < n; i++) {
      tot[i] += g.daily[i];
      if (g.visits >= 25000) est[i] += g.daily[i];
    }
  }
  const allSlope = log1pSlope(tot);
  const estSlope = log1pSlope(est);

  // No-breakout week: nothing broke out, so only an empty list scores.
  if (allSlope < GATE_ALL || (allSlope < GATE_BAND && estSlope < 0)) return [];

  let cap: number;
  let threshold: number;
  let youngDiscount: number;
  if (estSlope > VIRAL_EST || allSlope > VIRAL_ALL) {
    cap = CAP_VIRAL;
    threshold = TH_VIRAL;
    youngDiscount = 1;
  } else if (allSlope > NORMAL_ALL) {
    cap = CAP_NORMAL;
    threshold = TH_NORMAL;
    youngDiscount = YOUNG_DISCOUNT_NORMAL;
  } else {
    cap = CAP_QUIET;
    threshold = TH_QUIET;
    youngDiscount = YOUNG_DISCOUNT_QUIET;
  }

  const scored: { id: string; p: number }[] = [];
  for (const g of games) {
    if (g.visits >= 25000) continue;
    const { p, nnz } = breakoutScore(g);
    const adj = nnz <= 5 ? p * youngDiscount : p;
    if (adj >= threshold) scored.push({ id: g.id, p: adj });
  }
  scored.sort((a, b) => b.p - a.p || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return scored.slice(0, cap).map((s) => s.id);
}

function parseGame(raw: unknown): Game | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o.id === "string" ? o.id : "";
  if (id === "") return null;
  const dailyRaw = Array.isArray(o.daily_visits) ? o.daily_visits : [];
  const daily = dailyRaw.map((x) => {
    const v = Number(x);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  });
  return {
    id,
    visits: Number(o.visits) || 0,
    favorites: Number(o.favorites) || 0,
    avgSessionMin: Number(o.avg_session_min) || 0,
    daysSinceRelease: Number(o.days_since_release) || 0,
    daily,
  };
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  let inPath: string;
  let outPath: string;
  if (process.argv[2]) {
    // Local testing: node main.ts <input> <output>
    inPath = process.argv[2];
    outPath = process.argv[3] ?? join(outputDir, "answer.out");
  } else {
    const ins = readdirSync(inputDir).filter((f) => f.endsWith(".in")).sort();
    if (ins.length === 0) {
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(join(outputDir, "answer.out"), '{"ranked":[]}\n', "utf8");
      return;
    }
    const id = ins[0].slice(0, -3);
    inPath = join(inputDir, ins[0]);
    outPath = join(outputDir, `${id}.out`);
  }
  let ranked: string[] = [];
  try {
    const snap = JSON.parse(readFileSync(inPath, "utf8")) as Record<string, unknown>;
    const rawGames = Array.isArray(snap.games) ? snap.games : [];
    const games: Game[] = [];
    for (const raw of rawGames) {
      const g = parseGame(raw);
      if (g !== null) games.push(g);
    }
    ranked = forecast(games);
  } catch {
    ranked = [];
  }
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(outPath, `${JSON.stringify({ ranked })}\n`, "utf8");
}

main();
