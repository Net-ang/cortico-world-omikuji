/**
 * 排 bug 之后补的回归测试。
 *
 * 覆盖三件事：
 * 1. 桌宠给「同一月份的较早日期」补写签文时，不能把最近七天的记录裁掉；
 * 2. 生图同一时刻只允许一个在途请求（连点不重复计费）；
 * 3. 统计不会因为同一天重复抽而重复计数。
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadSignContent } from '../src/content.ts';
import { OMIKUJI_DEFAULTS } from '../src/config.ts';
import { wordingFilePath, saveWording } from '../src/wording.ts';
import { readStats } from '../src/stats.ts';
import { OmikujiWorld } from '../src/world.ts';

const content = loadSignContent();
const PACKAGE_DIR = join(import.meta.dirname, '..');
const root = join(import.meta.dirname, '..', '.tmp-test', 'audit');
const TODAY = '2026-11-26';

function freshDir(name: string): string {
  const dir = join(root, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

const monthOf = (dir: string, date: string): string[] =>
  Object.keys(JSON.parse(readFileSync(wordingFilePath(dir, date), 'utf8')) as Record<string, unknown>);

test('同月补写旧日期，不会裁掉最近七天的记录', () => {
  const dir = freshDir('prune-anchor');
  for (const day of ['2026-11-24', '2026-11-25', '2026-11-26']) {
    saveWording(dir, day, `${day} 的句子`, undefined, `${day}T09:00:00+08:00`);
  }
  // 桌宠给同月一个较早的日期补写
  saveWording(dir, '2026-11-02', '同月回填的一句', undefined, '2026-11-02T09:00:00+08:00');

  const kept = monthOf(dir, TODAY);
  for (const day of ['2026-11-24', '2026-11-25', '2026-11-26']) {
    assert.ok(kept.includes(day), `${day} 不该被裁掉，实际剩下：${kept.join(', ')}`);
  }
  assert.ok(!kept.includes('2026-11-02'), '超过七天的回填仍应被裁掉（保留期照旧）');
});

test('裁剪锚点是文件里最新的日期，而不是写入日期', () => {
  const dir = freshDir('prune-anchor-2');
  saveWording(dir, '2026-11-26', '今天', undefined, '2026-11-26T09:00:00+08:00');
  saveWording(dir, '2026-11-20', '六天前', undefined, '2026-11-20T09:00:00+08:00');
  const kept = monthOf(dir, TODAY);
  assert.ok(kept.includes('2026-11-26'), '今天必须在');
  assert.ok(kept.includes('2026-11-20'), '六天前在窗口内，应当保留');
});

test('生图同一时刻只允许一个在途请求', async () => {
  const dir = freshDir('inflight');
  const world = new OmikujiWorld({
    cfg: {
      ...OMIKUJI_DEFAULTS,
      enabled: true,
      imageProvider: 'openai',
      imageKey: 'sk-proj-abcdefghijklmnopqrstuvwxyz012345',
    },
    timezone: 'Asia/Shanghai',
    dataDir: dir,
    packageDir: PACKAGE_DIR,
    content,
    now: () => `${TODAY}T10:00:00+08:00`,
    persist: () => {},
  });
  const ui = world.webUi('zh');

  // 第一次会真的去联网（这里必然失败），第二次应当在途锁挡住
  const first = ui.invoke!('now', 'image', []).then(() => 'ok', (error: Error) => error.message);
  const second = ui.invoke!('now', 'image', []).then(() => 'ok', (error: Error) => error.message);
  const [a, b] = await Promise.all([first, second]);
  assert.match(b, /还在画|在途|等它/, `第二次应被在途锁拒绝，实际：${b}`);
  assert.doesNotMatch(a, /还在画/, '第一次应当真的发出请求（这里会因联网失败而报别的错）');
});

test('统计：同一天重复抽只算一次', () => {
  const dir = freshDir('stats');
  const world = new OmikujiWorld({
    cfg: { ...OMIKUJI_DEFAULTS, enabled: true, salt: 'feedfacefeedface', wording: 'builtin' },
    timezone: 'Asia/Shanghai',
    dataDir: dir,
    packageDir: PACKAGE_DIR,
    content,
    now: () => `${TODAY}T10:00:00+08:00`,
  });
  world.drawFor(TODAY);
  world.drawFor(TODAY);
  world.drawFor(TODAY);
  const stats = readStats(dir);
  assert.equal(stats.draws, 1, '同一天抽三次也只算一天');
  assert.equal(stats.streak, 1);

  // 回看/补录不计数
  world.signFor('2026-11-20');
  assert.equal(readStats(dir).draws, 1);
});

test('未来日期在生图路径上也被挡住', async () => {
  const dir = freshDir('future-image');
  const world = new OmikujiWorld({
    cfg: { ...OMIKUJI_DEFAULTS, enabled: true, imageProvider: 'openai', imageKey: 'sk-proj-abcdefghijklmnopqrstuvwxyz012345' },
    timezone: 'Asia/Shanghai',
    dataDir: dir,
    packageDir: PACKAGE_DIR,
    content,
    now: () => `${TODAY}T10:00:00+08:00`,
    persist: () => {},
  });
  const ui = world.webUi('zh');
  await assert.rejects(ui.invoke!('now', 'image', ['2026-12-01']), /还没到/);
});

test('只有选好的供应商才记 key；认不出的 key 会被拒绝（未手选时）', async () => {
  const dir = freshDir('key-save');
  const cfg = { ...OMIKUJI_DEFAULTS, enabled: true };
  const patches: Array<Partial<typeof cfg>> = [];
  const world = new OmikujiWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: dir,
    packageDir: PACKAGE_DIR,
    content,
    now: () => `${TODAY}T10:00:00+08:00`,
    persist: (patch) => {
      patches.push(patch);
      Object.assign(cfg, patch);
    },
  });
  const ui = world.webUi('zh');

  await assert.rejects(
    ui.invoke!('now', 'imageKey', ['这不是任何一家的 key']),
    /认不出是哪一家的/,
    '没手选供应商、又认不出形状时应拒绝，别存下用不了的 key',
  );

  await ui.invoke!('now', 'imageKey', ['sk-0123456789abcdef0123456789abcdef']);
  assert.equal(patches.at(-1)?.imageProvider, 'qwen', '千问形状的 key 应自动匹配到 qwen');
  assert.equal(world.imageProvider(), 'qwen');
});
