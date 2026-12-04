import { describeTools, type WorldDefinition } from 'cortico/world.ts';
import type { Language } from 'cortico/core/language.ts';
import {
  FONT_LABELS,
  FONT_OPTIONS_KIND,
  IMAGE_OPTIONS_KIND,
  OMIKUJI_DEFAULTS,
  WORDING_OPTIONS_KIND,
  type OmikujiConfigSection,
  type TextFont,
} from './config.ts';
import { loadSignContent } from './content.ts';
import { OMIKUJI_TOOL_DECLS, OmikujiWorld } from './world.ts';
import { IMAGE_PROVIDERS } from './imageapi.ts';
import { resolvePackageDir } from './assets.ts';

export const OMIKUJI: WorldDefinition<OmikujiConfigSection> = {
  id: 'omikuji',
  label: '精灵日签',
  defaults: () => ({ ...OMIKUJI_DEFAULTS }),
  configOptions: (kind: string, language: Language) => {
    const chinese = language === 'zh' || language === 'zh-Hant';
    if (kind === IMAGE_OPTIONS_KIND) {
      const items = [
        { value: 'off', label: chinese ? '关闭（默认）' : 'Off (default)' },
        ...IMAGE_PROVIDERS.map((preset) => ({ value: preset.id, label: preset.label[chinese ? 'zh' : 'en'] })),
      ];
      return items;
    }
    if (kind === FONT_OPTIONS_KIND) {
      return (Object.keys(FONT_LABELS) as TextFont[]).map((font) => ({
        value: font,
        label: FONT_LABELS[font][chinese ? 'zh' : 'en'],
      }));
    }
    if (kind !== WORDING_OPTIONS_KIND) return [];
    return chinese
      ? [
          { value: 'pet', label: '桌宠自己写' },
          { value: 'builtin', label: '内置文案' },
        ]
      : [
          { value: 'pet', label: 'Written by the pet' },
          { value: 'builtin', label: 'Built-in wording' },
        ];
  },
  create: (ctx) =>
    new OmikujiWorld({
      cfg: ctx.cfg,
      timezone: ctx.timezone,
      dataDir: ctx.dataDir,
      // 注意：不能用 ctx.packageDir——那是 **bot** 的包目录，不是本 World 的。
      // 媒体与签库都在本包内，路径必须由本模块位置反推（见 assets.ts）。
      packageDir: resolvePackageDir(ctx.packageDir),
      content: loadSignContent(),
      // 生图 key 存在配置里（用户填一次就一直记得）；不用 .env，避免两套来源打架
      persist: (patch) => ctx.persist(patch),
    }),
  describe: {
    tools: describeTools(OMIKUJI_TOOL_DECLS, {
      omikuji_draw: {
        zh: '取某一天的签；不传日期就是今天。同一天在同一台机器上永远是同一张。带 peek 时只问「今天抽了没有」，不抽。',
        en: "Returns the slip for a date, today by default. The same date is the same slip on this machine. With peek it only reports whether today has been drawn.",
      },
      omikuji_record: {
        zh: '把桌宠自己写好的那一签记下来；同一天只认第一份。内置文案模式下只回一句说明。',
        en: 'Stores the slip the pet wrote; the first text for a date is the one kept. In built-in wording mode it just answers with a note.',
      },
    }),
    events: [
      {
        type: 'omikuji.started',
        description: {
          zh: 'World 挂载完成：今天抽过就带上档位与分数，没抽过只说还没抽（不带分数）。',
          en: "The World was mounted: with today's grade and score when it was already drawn, and a plain note when it was not.",
        },
      },
      {
        type: 'omikuji.reminder',
        description: {
          zh: '九点之后今天还没抽签时提醒一次（每天最多一次，随下一批消息捎带）。',
          en: 'A once-a-day nudge after 9am when the day is still undrawn (delivered with the next batch).',
        },
      },
      {
        type: 'omikuji.settled',
        description: {
          zh: '每天早上七点之后第一次巡检时结算昨天：抽过就用当时那张，没抽就用「日期 + 固定盐」补录并冻结，同时报出新的一天。',
          en: 'Once a day at the first tick after 7am: the previous day is settled — the slip drawn that day, or a fixed-salt fill-in when nobody drew — and the new day is announced.',
        },
      },
    ],
  },
};
