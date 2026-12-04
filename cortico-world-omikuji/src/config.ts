import type { ConfigGroup } from 'cortico/core/types.ts';
import type { WordingMode } from './daily.ts';

/** 面板字体族。值只是「选哪一种」，真正的 font-family 栈在 dist/webui.css 里。 */
export type TextFont = 'kai' | 'hand' | 'song' | 'li' | 'hei' | 'round' | 'wenkai';

/** config.json 的 worlds.omikuji 段，默认禁用。 */
export interface OmikujiConfigSection {
  /**
   * 生图供应商。`off` = 不开（默认）。
   *
   * 开了也只是「面板上多一个按钮」——**只有用户点它才会发请求**，扩展自己不会去调。
   * key 不进这个文件，走部署目录的 `.env`（见 `src/imageapi.ts` 里的 keyEnv）。
   */
  imageProvider: 'off' | 'openai' | 'gemini' | 'qwen' | 'seedream';
  /**
   * 生图用的 key（你自己那一家的）。
   *
   * 放在配置里是为了「填一次就一直记得」；如果不想写在配置里，也可以留空，
   * 改用面板上那个输入框（会写进部署目录的 .env，仅本人可读）。
   */
  imageKey: string;
  /** 生图的根地址；留空用该供应商的预设地址（换成兼容网关或代理时填这里）。 */
  imageBaseUrl: string;
  /** 生图的模型名；留空用该供应商的预设模型。 */
  imageModel: string;
  /** 图片保存目录；留空用「图片\精灵日签」。 */
  imageSaveDir: string;
  enabled: boolean;
  /**
   * 固定的本机盐，现在只当回落用。
   *
   * 每天的签用当天现摇的随机盐（`omikuji-days.json`，只留七天）；七天以外的日期没有当日盐了，
   * 才回落到这个固定盐去算。留空就用自动生成的那一个。
   */
  salt: string;
  /** 措辞归谁写：`builtin` 用签库成句，`pet` 由桌宠自己写并落盘。 */
  wording: WordingMode;
  /**
   * 面板字体。
   *
   * 字号、字重、斜体不开放给用户：那是排版决定，写在 dist/webui.css 里。
   */
  fontFamily: TextFont;
}

export const OMIKUJI_DEFAULTS: OmikujiConfigSection = {
  // enabled 由 bot 声明决定，扩展自己改这个值不起作用（worldDefaults() 会覆盖）。
  enabled: false,
  salt: '',
  // 默认让桌宠自己写：这份扩展的意义是「她自己的签」，不是一批共用的句子。
  wording: 'pet',
  // 楷体：有手写的笔意，又不至于像行书那样难读。
  fontFamily: 'kai',
  // 生图默认关闭：一旦开启就涉及用户自己的 key、额度与外网上传，必须由用户主动打开。
  imageProvider: 'off',
  imageKey: '',
  imageBaseUrl: '',
  imageModel: '',
  imageSaveDir: '',
};

/** 生图供应商下拉项用的 kind。 */
export const IMAGE_OPTIONS_KIND = 'image-provider';

/** `x-options` 的 kind；`definition.configOptions()` 按它给下拉项。 */
export const WORDING_OPTIONS_KIND = 'omikuji.wording';
export const FONT_OPTIONS_KIND = 'omikuji.font';

/** 字体名 → 中英文标签。栈在 CSS 里，这里只给下拉项。 */
export const FONT_LABELS: Readonly<Record<TextFont, { zh: string; en: string }>> = {
  kai: { zh: '楷体（默认，有笔意）', en: 'Kai (brush-ish, default)' },
  hand: { zh: '手写（方正舒体 / 行楷）', en: 'Handwriting (Shuti / Xingkai)' },
  song: { zh: '宋体（印刷感）', en: 'Song / serif' },
  li: { zh: '隶书（古意）', en: 'Clerical script' },
  hei: { zh: '黑体（清爽）', en: 'Hei / sans' },
  round: { zh: '圆体（软）', en: 'Round' },
  wenkai: { zh: '霞鹜文楷（联网加载，跨机器一致）', en: 'LXGW WenKai (loaded from CDN)' },
};

export const OMIKUJI_CONFIG_GROUP: ConfigGroup = {
  id: 'world:omikuji',
  owner: 'world:omikuji',
  schema: {
    type: 'object',
    title: '精灵日签',
    properties: {
      'worlds.omikuji.wording': {
        type: 'string',
        title: '措辞由谁写',
        description: '默认由桌宠自己写：只给它分数、档位与写作约束，当天首次写下的正文会被保存并复用。切成「内置文案」则直接用签库成句，不花模型。',
        'x-options': WORDING_OPTIONS_KIND,
        'x-hot': true,
      },
      'worlds.omikuji.fontFamily': {
        type: 'string',
        title: '字体',
        description: '按名字引用本机字体：手写体走方正舒体 / 华文行楷，没装就退到楷体；「霞鹜文楷」是从 jsdelivr 取的开源字体（OFL），需要联网但跨机器一致。字体文件不随包分发。字号、字重、斜体是排版决定，由扩展自己定，不开放设置。',
        'x-options': FONT_OPTIONS_KIND,
        'x-hot': true,
      },
      'worlds.omikuji.imageProvider': {
        type: 'string',
        title: '生图供应商',
        description: '默认关闭，扩展不会自己去调任何接口。开启后「今日一签」页会多一个「生一张配图」按钮，只有你点它才会用你自己的 key 生成一张图；图片只在内存里显示与下载，扩展不保存。四家都支持逐级兜底：地址不通就换地址，模型名不存在就换模型（还会问服务端要目录），尺寸被拒就换写法。',
        'x-options': IMAGE_OPTIONS_KIND,
        'x-hot': true,
      },
      'worlds.omikuji.imageKey': {
        type: 'string',
        title: '生图 key',
        description: '你那一家的 API key，填一次就一直记得。上面若选「关闭」，这里贴的 key 会根据格式自动匹配供应商（sk-… 认 OpenAI、AIza… 认 Gemini、sk-+32 位十六进制认千问、UUID 形状认即梦）；认不出就不启用。注意：这里是明文保存在宿主配置文件里的；想更稳妥就留空，改用「今日一签」页上的输入框（写进部署 .env，仅本人可读）。',
        'x-hot': true,
      },
      'worlds.omikuji.imageBaseUrl': {
        type: 'string',
        title: '生图根地址（可选）',
        description: '一般留空即可。留空走该供应商的预设地址；千问会自己在「公共域名 / 你填的业务空间专属域名 / 兼容通道 / 原生通道」之间按顺序试。如果填了业务空间专属域名却报 403 Workspace endpoint access denied，说明这把 key 不在那个空间的授权范围内——清空这一项最省事，扩展会退回公共域名。',
        'x-hot': true,
      },
      'worlds.omikuji.imageSaveDir': {
        type: 'string',
        title: '生图保存到',
        description: '生成的图会存到这个文件夹，文件名是当天日期，同一天重新生成会覆盖。留空用「图片\\精灵日签」。这张图是你的文件，扩展不参与它的去留。',
        'x-hot': true,
      },
      'worlds.omikuji.imageModel': {
        type: 'string',
        title: '生图模型（可选）',
        description: '留空用预设模型（OpenAI 的 gpt-image-1、Gemini 的 gemini-2.5-flash-image、千问的 qwen-image、即梦的 doubao-seedream-5-0-260128）。各家的模型名换代很快、账号目录也各不相同：报「模型不存在」时扩展会先按各家梯队往下换，再问服务端 /models 把账号里真有的生图模型试一遍，并把实际用的是哪个写在面板上。你也可以直接填确定有的那一个。',
        'x-hot': true,
      },
      'worlds.omikuji.salt': {
        type: 'string',
        title: '固定本机盐（回落用）',
        description: '每天的签用当天现摇的随机盐（只留七天）；七天以外的日期才回落到这个固定盐。留空用自动生成的那一个。',
        'x-hot': true,
      },
    },
  },
};
