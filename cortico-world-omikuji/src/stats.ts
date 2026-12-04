/**
 * 只记数字的统计。
 *
 * 为什么只记数字：七天保留期是这套东西的一部分哲学——过去的事会散，留下的只是
 * 「走了多远」。所以这里**不存任何签文、不存日期明细**，只有几个整数：
 * 抽过多少天、化解过几次、连续抽了几天、各档位命中过几次。
 *
 * 文件恒定几十到几百字节，永远不会因为用得久而变大。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const STATS_FILE_NAME = 'omikuji-stats.json';

export interface OmikujiStats {
  /** 真正抽过签的天数（补录不算）。 */
  draws: number;
  /** 第一次抽签的日期。 */
  since: string | null;
  /** 最近一次抽签的日期。 */
  last: string | null;
  /** 连续抽签天数（按 last 往前数）。 */
  streak: number;
  /** 各档位命中次数。 */
  tiers: Record<string, number>;
  /** 逢凶化吉成功的次数。 */
  huaji: number;
}

const EMPTY: OmikujiStats = { draws: 0, since: null, last: null, streak: 0, tiers: {}, huaji: 0 };

function statsPath(dataDir: string): string {
  return join(dataDir, STATS_FILE_NAME);
}

/** 读统计；文件不在或坏了就当还没开始。只读，不写盘。 */
export function readStats(dataDir: string): OmikujiStats {
  try {
    const raw = JSON.parse(readFileSync(statsPath(dataDir), 'utf8')) as Partial<OmikujiStats>;
    return {
      draws: Number.isInteger(raw.draws) ? raw.draws! : 0,
      since: typeof raw.since === 'string' ? raw.since : null,
      last: typeof raw.last === 'string' ? raw.last : null,
      streak: Number.isInteger(raw.streak) ? raw.streak! : 0,
      tiers: raw.tiers && typeof raw.tiers === 'object' ? { ...raw.tiers } : {},
      huaji: Number.isInteger(raw.huaji) ? raw.huaji! : 0,
    };
  } catch {
    return { ...EMPTY, tiers: {} };
  }
}

function write(dataDir: string, stats: OmikujiStats): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(statsPath(dataDir), `${JSON.stringify(stats, null, 2)}\n`, 'utf8');
  } catch {
    // 记不上就算了，统计是锦上添花
  }
}

/** 前一天（`2026-11-26` → `2026-11-25`）。 */
function dayBefore(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/**
 * 记一次真抽签（补录不算）。
 *
 * 同一天重复抽不会重复计数——`omikuji-days.json` 本身保证一天只有一次摇盐，
 * 这里再用 `last` 兜一层。连续天数：昨天抽过就 +1，否则从 1 重新数。
 */
export function bumpDraw(dataDir: string, date: string, tierId: string): OmikujiStats {
  const stats = readStats(dataDir);
  if (stats.last === date) return stats;
  const streak = stats.last === dayBefore(date) ? stats.streak + 1 : 1;
  const next: OmikujiStats = {
    draws: stats.draws + 1,
    since: stats.since ?? date,
    last: date,
    streak,
    tiers: { ...stats.tiers, [tierId]: (stats.tiers[tierId] ?? 0) + 1 },
    huaji: stats.huaji,
  };
  write(dataDir, next);
  return next;
}

/** 记一次逢凶化吉（同一天只算一次）。 */
export function bumpHuaji(dataDir: string): OmikujiStats {
  const stats = readStats(dataDir);
  const next: OmikujiStats = { ...stats, huaji: stats.huaji + 1 };
  write(dataDir, next);
  return next;
}
