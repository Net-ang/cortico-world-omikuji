/**
 * 生图：多供应商适配。
 *
 * 设计要点：
 * - **默认关闭**。只有用户在面板上点「生一张配图」时才会发请求，绝不自动调用。
 * - **key 不进配置文件**：走宿主注入的 `storeSecret()` 写进部署 `.env`（仅本人可读）。
 *   每家一个环境变量名，切换供应商不会互相覆盖。
 * - **零落盘**：生成的图只以内存字节返回给面板（`$binary`），扩展自己不存任何图片。
 * - 四家的协议各不相同，差异全收在这个文件里：
 *
 *   | 预设 | 默认地址 | 默认模型 | 返回 |
 *   |---|---|---|---|
 *   | openai（GPT） | api.openai.com/v1 | gpt-image-1 | `data[0].b64_json` |
 *   | gemini | generativelanguage.googleapis.com/v1beta | gemini-2.5-flash-image | `parts[].inlineData.data` |
 *   | qwen（千问／通义） | dashscope.aliyuncs.com/api/v1 | qwen-image | `output.choices[0].message.content[].image`（URL，需再取一次） |
 *   | seedream（即梦／方舟） | ark.cn-beijing.volces.com/api/v3 | doubao-seedream-5-0-260128 | `data[0].url` 或 `b64_json` |
 *
 * 表里只是「第一枪」：四家都会按「地址 × 模型」逐级兜底（见 `runPlan`），
 * 因为服务端的模型名会换代、账号目录也各不相同，谁都不该只有一次机会。
 */

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type ImageProvider = 'off' | 'openai' | 'gemini' | 'qwen' | 'seedream';

export interface ImageProviderPreset {
  id: Exclude<ImageProvider, 'off'>;
  /** 设置页里的显示名。 */
  label: { zh: string; en: string };
  /** 默认根地址，可在设置里改（走代理、换成兼容网关时用得上）。 */
  baseUrl: string;
  /** 默认模型名。 */
  model: string;
  /** 去哪儿申请 key 的一句话提示。 */
  hint: { zh: string; en: string };
}

export const IMAGE_PROVIDERS: readonly ImageProviderPreset[] = [
  {
    id: 'openai',
    label: { zh: 'OpenAI（GPT 生图）', en: 'OpenAI (GPT images)' },
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-image-1',
    hint: { zh: 'platform.openai.com 的 API key', en: 'API key from platform.openai.com' },
  },
  {
    id: 'gemini',
    label: { zh: 'Gemini（Nano Banana）', en: 'Gemini (Nano Banana)' },
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash-image',
    hint: { zh: 'Google AI Studio 的 API key', en: 'API key from Google AI Studio' },
  },
  {
    id: 'qwen',
    label: { zh: '千问（通义万相 qwen-image）', en: 'Qwen (qwen-image)' },
    baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    model: 'qwen-image',
    hint: { zh: '阿里云百炼（DashScope）的 API key', en: 'API key from Alibaba Cloud DashScope' },
  },
  {
    id: 'seedream',
    label: { zh: '即梦 Seedream（火山方舟）', en: 'Seedream (Volcengine Ark)' },
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    /*
     * 方舟的模型名带日期后缀，会换代；`doubao-seedream-5-0-260128` 是 5.0 标准
     * （与 5.0 lite 同一个模型的另一个名字）。老名字 3-0-t2i-250415 已退，只留在梯队里当保底。
     */
    model: 'doubao-seedream-5-0-260128',
    hint: { zh: '火山方舟控制台的 API key', en: 'API key from the Volcengine Ark console' },
  },
];

/**
 * 按 key 的格式猜它属于哪一家。
 *
 * 不是为了猜得准，而是为了「用户只贴了 key、没选供应商」时能自动配上：
 * 认得出就用，认不出就当没选（不瞎猜，免得把请求发到错的服务上）。
 *
 * 依据各家公开的 key 前缀/形状：
 * - `sk-proj-…` / 较长的 `sk-…`  → OpenAI
 * - `AIza…`                        → Gemini（Google AI Studio）
 * - `sk-` + 32 位十六进制          → 千问（DashScope）
 * - UUID 形状（8-4-4-4-12）         → 即梦（火山方舟）
 */
export function detectProvider(key: string): Exclude<ImageProvider, 'off'> | null {
  const value = key.trim();
  if (value.length < 16) return null;
  if (/^sk-ant-/i.test(value)) return null;                       // Anthropic 的 key，我们没有这家的生图
  if (/^AIza[0-9A-Za-z_-]{20,}$/.test(value)) return 'gemini';
  if (/^sk-proj-/i.test(value)) return 'openai';
  if (/^sk-ws-/i.test(value)) return 'qwen';                         // 百炼 workspace key
  if (/^sk-[0-9a-f]{32}$/i.test(value)) return 'qwen';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return 'seedream';
  if (/^sk-[A-Za-z0-9_-]{20,}$/i.test(value)) return 'openai';
  return null;
}

export function presetOf(provider: ImageProvider): ImageProviderPreset | null {
  return IMAGE_PROVIDERS.find((preset) => preset.id === provider) ?? null;
}

export interface ImageRequest {
  provider: ImageProvider;
  /** 根地址；空就用预设的。 */
  baseUrl?: string;
  /** 模型名；空就用预设的。 */
  model?: string;
  apiKey: string;
  prompt: string;
  /** 超时（毫秒），默认 90 秒——生图本来就慢。 */
  timeoutMs?: number;
  /** 测试用：替换全局 fetch。 */
  fetchImpl?: typeof fetch;
}

export interface ImageResult {
  bytes: Buffer;
  mime: string;
  /** 实际出图的那条地址（兜底之后可能跟你填的不一样）。 */
  endpoint?: string;
  /** 实际出图用的模型名。 */
  model?: string;
  /**
   * 走了兜底才成功时的一句说明。
   *
   * 为什么要有它：兜底能让人少调一次配置，但如果一声不响地换掉地址与模型，
   * 用户下次换个日子又踩同一个坑，还以为是随机失败。所以「这次是从哪儿出来的」要说清。
   */
  note?: string;
}

/** 生图失败时说人话：分类留给面板显示。 */
export class ImageError extends Error {
  readonly kind: 'no-key' | 'auth' | 'rate' | 'rejected' | 'timeout' | 'network' | 'shape' | 'off';

  constructor(kind: ImageError['kind'], message: string) {
    super(message);
    this.kind = kind;
    this.name = 'ImageError';
  }
}

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * 按字节认图，别信 content-type。
 *
 * 真机上见过：OSS 给的水墨图是 JPEG，响应头却写 image/png；照着它存就成了「.png 的 JPEG」。
 * 落盘扩展名从这里的返回值来，所以必须按文件头认。
 */
function sniffMime(bytes: Buffer, declared: string): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (bytes.length >= 4 && bytes.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  return declared.startsWith('image/') ? declared : 'image/png';
}

const trimSlash = (url: string): string => url.replace(/\/+$/, '');

/**
 * 归一化用户填的根地址。
 *
 * 最常见的错：把「OpenAI 兼容模式」的地址填进来了。
 * 百炼的 `/compatible-mode/v1` 只提供对话与向量模型，**生图不在兼容模式里**，
 * 拿它去请求 `qwen-image` 一律 `Model not exist`。这里把这类地址纠回原生 api/v1。
 */
export function normalizeBaseUrl(provider: ImageProvider, raw: string | undefined, preset: ImageProviderPreset): string {
  const value = trimSlash((raw ?? '').trim());
  if (!value) return trimSlash(preset.baseUrl);

  if (provider === 'qwen') {
    /*
     * 千问生图有两条官方通道，**都支持生图**：
     *   - 原生：{base}/api/v1/services/aigc/multimodal-generation/generation
     *   - OpenAI 兼容：{base}/compatible-mode/v1/images/generations（同步、非流式）
     * 用户填的是哪个就按哪个发——之前把 compatible-mode 改写成 /api/v1，
     * 等于把请求换到了另一条通道上，workspace 专属域名下会 404 Model not exist。
     * 这里只做「去掉多余后缀」这种无损清理。
     */
    const cleaned = value
      .replace(/\/(images\/generations|chat\/completions|responses)$/i, '')
      .replace(/\/services\/aigc\/[^ ]*$/i, '');
    if (/\/compatible-mode\/v1$/i.test(cleaned)) return cleaned;      // 兼容通道，原样用
    if (/\/api\/v1$/i.test(cleaned)) return cleaned;                  // 原生通道，原样用
    if (/^https?:\/\/[^/]+$/i.test(cleaned)) return `${cleaned}/api/v1`;  // 只填域名 → 走原生
    return cleaned;
  }

  // 其余三家：去掉误粘进来的端点后缀
  return value
    .replace(/\/(chat\/completions|images\/generations|responses)$/i, '')
    .replace(/\/models\/[^/]+:generateContent$/i, '');
}

/** 从响应里挑第一张图，兼容「内联 base64」与「给个 URL 让客户端再取」两种。 */
async function readImagePayload(
  json: unknown,
  doFetch: typeof fetch,
  timeoutMs: number,
): Promise<ImageResult> {
  const asRecord = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === 'object' ? (value as Record<string, unknown>) : null;

  const fromBase64 = (data: unknown, mime = 'image/png'): ImageResult | null => {
    if (typeof data !== 'string' || data.length === 0) return null;
    const bytes = Buffer.from(data, 'base64');
    return bytes.length > 0 ? { bytes, mime: sniffMime(bytes, mime) } : null;
  };

  const fromUrl = async (url: string): Promise<ImageResult> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await doFetch(url, { signal: controller.signal });
      if (!res.ok) throw new ImageError('network', `取图失败：HTTP ${res.status}`);
      // content-type 只当兜底：OSS 上的图常被标成 image/png，实际是 JPEG
      const declared = res.headers.get('content-type') ?? 'image/png';
      const bytes = Buffer.from(await res.arrayBuffer());
      return { bytes, mime: sniffMime(bytes, declared) };
    } finally {
      clearTimeout(timer);
    }
  };

  const root = asRecord(json);
  if (!root) throw new ImageError('shape', '返回不是 JSON 对象');

  // OpenAI / Seedream：data[0].b64_json | data[0].url
  const data = root.data;
  if (Array.isArray(data) && data.length > 0) {
    const first = asRecord(data[0]);
    if (first) {
      const b64 = fromBase64(first.b64_json);
      if (b64) return b64;
      if (typeof first.url === 'string') return await fromUrl(first.url);
    }
  }

  // Gemini：candidates[0].content.parts[].inlineData
  const candidates = root.candidates;
  if (Array.isArray(candidates) && candidates.length > 0) {
    const content = asRecord(asRecord(candidates[0])?.content);
    const parts = content?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        const inline = asRecord(asRecord(part)?.inlineData) ?? asRecord(asRecord(part)?.inline_data);
        if (inline) {
          const got = fromBase64(inline.data, typeof inline.mimeType === 'string' ? inline.mimeType : 'image/png');
          if (got) return got;
        }
      }
    }
  }

  // 千问：output.choices[0].message.content[] 里挑带 image 的那一项
  const output = asRecord(root.output);
  const choices = output?.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const message = asRecord(asRecord(choices[0])?.message);
    const parts = message?.content;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        const item = asRecord(part);
        if (!item) continue;
        if (typeof item.image === 'string') return await fromUrl(item.image);
        const inline = fromBase64(item.image_base64);
        if (inline) return inline;
      }
    }
  }

  throw new ImageError('shape', '返回里没找到图片');
}

/** 千问两条通道的请求体：地址 + JSON。 */
function buildQwenBody(
  base: string,
  model: string,
  prompt: string,
): { url: string; payload: unknown; channel: 'native' | 'compatible' } {
  const b = trimSlash(base);
  if (/\/compatible-mode\/v1$/i.test(b)) {
    // OpenAI 兼容模式：同步、非流式，文生图就是 /images/generations
    return {
      url: `${b}/images/generations`,
      payload: { model, prompt, n: 1, size: '1024*1024', watermark: false },
      channel: 'compatible',
    };
  }
  // 原生 DashScope：multimodal-generation
  return {
    url: `${b}/services/aigc/multimodal-generation/generation`,
    payload: {
      model,
      input: { messages: [{ role: 'user', content: [{ text: prompt }] }] },
      parameters: { n: 1, watermark: false },
    },
    channel: 'native',
  };
}

/** 千问的公共域名。业务空间专属域名被拒时，这里往往还通。 */
const QWEN_PUBLIC_ORIGIN = 'https://dashscope.aliyuncs.com';

/** 一次尝试要发的东西：地址、头、请求体。 */
interface ImageStep {
  url: string;
  headers: Record<string, string>;
  payload: unknown;
}

/**
 * 一家的生图计划：候选地址、候选模型、怎么拼请求、怎么问目录。
 *
 * 四家**共用同一条兜底链**（`runPlan`），差异全部收在这几个字段里。
 * 分开写两份（千问一份、其余一份）的代价已经付过一次：
 * 千问能自己兜底，其它三家一发就死，同一个 bug 得修两遍。
 */
interface ImagePlan {
  provider: Exclude<ImageProvider, 'off'>;
  /** 候选根地址，第一个是用户填的（没有就是预设的）。 */
  endpoints: string[];
  /** 候选模型名，第一个是用户填的（没有就是预设的）。会随「问到的目录」增长。 */
  models: string[];
  /** 拼一次请求。 */
  build(base: string, model: string): ImageStep;
  /** 问服务端「你这儿有哪些生图模型」；拿不到返回空数组。 */
  list(base: string): Promise<string[]>;
}

/**
 * 各家的模型梯队。
 *
 * 为什么需要：服务端的模型名会换代（`doubao-seedream-3-0-t2i-250415` 这类带日期的已经退场），
 * 账号目录也各不相同。碰到「Model not exist」就按这个顺序换，不必等人来改代码。
 * 里面只放**验证过或另有出处**的名字；问到的目录会接在梯队后面（见 `rankModels`）。
 */
const MODEL_LADDER: Readonly<Record<Exclude<ImageProvider, 'off'>, readonly string[]>> = {
  openai: ['gpt-image-1', 'gpt-image-1-mini', 'dall-e-3'],
  gemini: ['gemini-2.5-flash-image', 'gemini-3-pro-image-preview', 'gemini-2.0-flash-preview-image-generation'],
  qwen: ['qwen-image', 'qwen-image-3.0', 'qwen-image-2.0', 'qwen-image-plus'],
  seedream: ['doubao-seedream-5-0-260128', 'doubao-seedream-5-0-pro-260628', 'doubao-seedream-3-0-t2i-250415'],
};

/** 一次生图最多发几个请求。失败的尝试不花钱，但要花时间，所以给个上限。 */
const MAX_ATTEMPTS = 12;

/** 同一个 host 上的另一条通道（自动兜底时用）。 */
function siblingQwenBase(base: string): string | null {
  const b = trimSlash(base);
  const origin = /^(https?:\/\/[^/]+)/i.exec(b)?.[1];
  if (!origin) return null;
  return /\/compatible-mode\/v1$/i.test(b) ? `${origin}/api/v1` : `${origin}/compatible-mode/v1`;
}

/**
 * 千问要试的地址，按「你填的 → 同 host 另一条通道 → 公共域名两条通道」排。
 *
 * 为什么连公共域名也排进来：业务空间专属域名只认该空间自己签发的 key，
 * 别的 key 打过去一律 403 Workspace endpoint access denied——与其让用户回去改设置，
 * 不如就地试一次公共域名。成功率高，失败也只是多一个几百毫秒的请求。
 */
function qwenEndpoints(base: string, preset: ImageProviderPreset): string[] {
  const list: string[] = [];
  const add = (value: string): void => {
    const cleaned = normalizeBaseUrl('qwen', value, preset);
    if (cleaned && !list.includes(cleaned)) list.push(cleaned);
  };
  add(base);
  const sibling = siblingQwenBase(normalizeBaseUrl('qwen', base, preset));
  if (sibling) add(sibling);
  add(`${QWEN_PUBLIC_ORIGIN}/api/v1`);
  add(`${QWEN_PUBLIC_ORIGIN}/compatible-mode/v1`);
  return list;
}

/**
 * 问一句「你这儿到底有哪些生图模型」。
 *
 * 借的是「大肥鱼去旅游」插件那套做法：模型名对不上时不要让人去猜，
 * 服务端自己就有目录，问一声把它列出来。拿不到列表就返回空，照常报原来的错——
 * 不能因为「提示失败」把流程带歪。
 *
 * 三家的返回形状不一样：OpenAI 兼容系是 `{data:[{id}]}`，Gemini 是 `{models:[{name:'models/…'}]}`，
 * 两种都认。
 */
async function listImageModels(
  base: string,
  headers: Record<string, string>,
  filter: RegExp,
  doFetch: typeof fetch,
): Promise<string[]> {
  try {
    const res = await doFetch(`${trimSlash(base)}/models`, { headers, signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return [];
    const json = (await res.json()) as { data?: { id?: unknown }[]; models?: { name?: unknown }[] } | null;
    const raw = [...(json?.data ?? []), ...(json?.models ?? [])];
    return raw
      .map((item) => (item as { id?: unknown; name?: unknown }).id ?? (item as { name?: unknown }).name)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
      .map((id) => id.replace(/^models\//, ''))
      .filter((id) => filter.test(id));
  } catch {
    return [];
  }
}

/** 从模型名里抠版本号：`qwen-image-3.0-pro` → 3.0；抠不到就是 0。 */
function versionOf(id: string): number {
  const match = /(\d+)(?:\.(\d+))?/.exec(id.replace(/image-?/i, ''));
  return match ? Number(`${match[1]}.${match[2] ?? 0}`) : 0;
}

/**
 * 把服务端列的模型排个先后：版本高的先来，`-pro` 排在同版本普通版后面。
 *
 * 「能出图就行」——没必要默认替人挑最贵的那一档。
 */
function rankModels(ids: readonly string[], exclude: readonly string[]): string[] {
  return ids
    .filter((id, index) => ids.indexOf(id) === index && !exclude.includes(id))
    .map((id, index) => ({ id, index, version: versionOf(id), pro: /-pro\b/i.test(id) ? 1 : 0 }))
    .sort((a, b) => a.pro - b.pro || b.version - a.version || a.index - b.index)
    .slice(0, 3)
    .map((item) => item.id);
}

/**
 * 400/422 上原地补救一次：先换尺寸字段名，再干脆不带尺寸。
 *
 * 现实里三种 400 长得一模一样，判据只能是错误文本：
 *   - 百炼血统只认 `image_size`，传 `size` 直接拒；
 *   - 方舟 seedream 5.0 最低 3,686,400 像素（2560×1440），小尺寸必拒；
 *   - 有的模型压根不收尺寸参数。
 */
function repairStep(step: ImageStep, status: number, body: string): ImageStep | null {
  if (status !== 400 && status !== 422) return null;
  if (!/size|尺寸|像素|pixel|resolution|分辨率/i.test(body)) return null;
  if (!step.payload || typeof step.payload !== 'object') return null;
  const payload = { ...(step.payload as Record<string, unknown>) };
  if ('size' in payload) {
    if (/image_size/i.test(body)) {
      // ① 换成百炼血统认的字段名
      payload.image_size = payload.size;
      delete payload.size;
      return { ...step, payload };
    }
    // ② 尺寸值本身不收：不带尺寸，让服务商用默认值
    delete payload.size;
    return { ...step, payload };
  }
  if ('image_size' in payload) {
    payload.size = payload.image_size;
    delete payload.image_size;
    return { ...step, payload };
  }
  return null;
}

/** 这次失败该「换模型」「换地址」还是「别试了」。 */
type NextStep = 'next-model' | 'next-endpoint' | 'stop';

/**
 * 这是不是「模型名不对」。
 *
 * 各家的说法五花八门，实测见过：`Model not exist.`（百炼）、
 * `model_not_found`（OpenAI）、`models/gemini-2.5-flash-image is not found`（Gemini）、
 * `The model ... does not exist`（方舟）。只认 `model not exist` 那一句，
 * 三种 404 就会被当成「地址不通」，白白错过换模型的机会。
 *
 * 判据：错误文本里既提到 model（或 models/ 前缀路径），又带「没有」的意思。
 * 空体的 404 是「这条路由不存在」，不算。
 */
function isModelError(body: string): boolean {
  if (!body.trim()) return false;
  const mentionsModel = /model/i.test(body);
  const saysMissing = /not exist|not_found|not found|does not exist|doesn'?t exist|no such|invalid|unsupported/i.test(body);
  return mentionsModel && saysMissing;
}

/**
 * 判一次失败的性质。
 *
 * 分三类，因为三种毛病的解法完全不同：
 *   - `next-model`：地址通了但这个模型名在账号里没有 → 换模型名；
 *   - `next-endpoint`：地址/权限不通（403 业务空间拒访、401、404 路由不存在、5xx）→ 换地址；
 *   - `stop`：参数不对或限流 → 换哪儿都一样，别再花时间。
 *
 * `perModelRoute`：地址里本身就带着模型名（Gemini 的 `/models/<名字>:generateContent`）。
 * 那种地址上的 404 只可能是「这个模型没有」，不可能「这条路不存在」——照样换模型。
 */
function nextStepAfter(status: number, body: string, perModelRoute = false): NextStep {
  if (isModelError(body)) return 'next-model';
  if (status === 404 && perModelRoute) return 'next-model';
  if (status === 401 || status === 403 || status === 404 || status >= 500) return 'next-endpoint';
  return 'stop';
}

/** 一次失败的一句话说清（兜底说明与最终报错都用它）。 */
function reasonOf(status: number, body: string, perModelRoute = false): string {
  if (/workspace endpoint access denied/i.test(body)) return `这个 key 无权访问该业务空间专属域名（HTTP ${status}）`;
  if (isModelError(body) || (status === 404 && perModelRoute)) return `账号里没有这个模型（HTTP ${status}）`;
  if (status === 401) return `key 不被接受（HTTP ${status}）`;
  if (status === 403) return `没有权限（HTTP ${status}）`;
  if (status === 404) return `这条地址上没有这个接口（HTTP ${status}）`;
  if (status === 429) return `限流或额度用尽（HTTP ${status}）`;
  return `HTTP ${status}`;
}

/** 地址压短：报错里要塞好几个地址，带协议头太占地方。 */
function shortUrl(url: string): string {
  const trimmed = url.replace(/^https?:\/\//i, '');
  return trimmed.length > 64 ? `${trimmed.slice(0, 61)}…` : trimmed;
}

function originOf(url: string): string {
  return /^(https?:\/\/[^/]+)/i.exec(url)?.[1] ?? url;
}

/** 把各家的错误话术归一成一句人话。 */
function classify(status: number, body: string): ImageError {
  const snippet = body.replace(/\s+/g, ' ').slice(0, 240);
  /*
   * 「模型不存在」有两种完全不同的原因，提示必须分开说，否则会把用户引到错方向：
   *   ① 模型名在这个账号的目录里没有（各家目录不同，换代的也快）；
   *   ② 这个地址本身不提供生图（比如某些网关只转发对话模型）。
   */
  if (/model not exist|model_not_found|invalid model/i.test(body)) {
    return new ImageError(
      'rejected',
      '这个地址上找不到生图模型（HTTP ' + status + '）：' + snippet
        + ' —— 两种可能：'
        + '① 模型名在你这个账号里没有（各家目录不同，去控制台看能用的那一个，填进「生图模型」）；'
        + '② 这个地址本身不提供生图（比如某些网关只转发对话模型）。',
    );
  }
  if (status === 401 || status === 403) return new ImageError('auth', `key 没通过（HTTP ${status}）：${snippet}`);
  if (status === 429) return new ImageError('rate', `限流或额度用尽（HTTP 429）：${snippet}`);
  if (status === 400 || status === 422) return new ImageError('rejected', `请求被拒（HTTP ${status}）：${snippet}`);
  return new ImageError('network', `HTTP ${status}：${snippet}`);
}

/** 发一次 POST，并把「连不上 / 超时」与「有回应但报错」分开。 */
async function postJson(
  step: ImageStep,
  doFetch: typeof fetch,
  timeoutMs: number,
): Promise<{ res: Response; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await doFetch(step.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...step.headers },
      body: JSON.stringify(step.payload),
      signal: controller.signal,
    });
    return { res, text: await res.text() };
  } catch (error) {
    const aborted = controller.signal.aborted;
    throw new ImageError(
      aborted ? 'timeout' : 'network',
      aborted
        ? `超过 ${Math.round(timeoutMs / 1000)} 秒没回音（${shortUrl(step.url)}）`
        : `连不上 ${shortUrl(step.url)}：${String(error).slice(0, 160)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ImageError('shape', `返回不是 JSON：${text.slice(0, 160)}`);
  }
}

/** 一次失败的记录：地址、模型、状态码、人话原因、原文片段、以及「下一步该动谁」。 */
interface ChainFailure {
  url: string;
  model: string;
  status: number;
  reason: string;
  snippet: string;
  kind: NextStep;
}

/** 走了兜底时的一句说明；一次就成返回 undefined。 */
function detourNote(input: {
  firstUrl: string;
  firstModel: string;
  url: string;
  model: string;
  failures: readonly ChainFailure[];
}): string | undefined {
  const parts: string[] = [];
  if (input.url !== input.firstUrl) {
    const reason = input.failures.find((item) => item.kind === 'next-endpoint')?.reason;
    parts.push(`你填的地址没通${reason ? `（${reason}）` : ''}，这次用的是 ${originOf(input.url)}`);
  }
  if (input.model !== input.firstModel) {
    parts.push(`模型 ${input.firstModel} 在你账号里没有，这次用的是 ${input.model}`);
  }
  return parts.length > 0 ? `${parts.join('；')}。` : undefined;
}

/** 全试完了还不行：把试过什么、接下来该动哪里写成一段话。 */
function chainFailure(
  failures: readonly ChainFailure[],
  wantedModel: string,
  available: readonly string[],
): ImageError {
  const seen = failures
    .slice(0, 4)
    .map((item) => `${shortUrl(item.url)} · ${item.model} → ${item.reason}${item.snippet ? `（${item.snippet}）` : ''}`);
  const rest = failures.length > 4 ? `；…共试了 ${failures.length} 次` : '';
  const hints: string[] = [];
  if (failures.some((item) => item.reason.includes('业务空间专属域名'))) {
    hints.push(
      '这把 key 不在那个业务空间专属域名的授权范围里：把设置里的「生图根地址」清空最省事'
        + '（扩展会走公共域名 dashscope.aliyuncs.com），或者换成该业务空间自己签发的 key。',
    );
  }
  if (failures.some((item) => item.reason.includes('账号里没有这个模型'))) {
    hints.push(
      `账号里没有 ${wantedModel} 这一档生图模型`
        + (available.length > 0
          ? `，服务端现在有的生图模型是：${available.slice(0, 6).join(' / ')}`
          : '（备选名字也都不认，去控制台看一眼能用的那一个）')
        + '——把能用的那一个填进「生图模型」。',
    );
  }
  const rates = failures.some((item) => item.status === 429);
  const authOnly = failures.length > 0 && failures.every((item) => item.status === 401 || item.status === 403);
  const serverOnly = failures.length > 0 && failures.every((item) => item.status >= 500);
  const kind: ImageError['kind'] = rates ? 'rate' : authOnly ? 'auth' : serverOnly ? 'network' : 'rejected';
  return new ImageError(kind, `试了 ${failures.length} 次都没出图：${seen.join('；')}${rest}。${hints.join('')}`);
}

/**
 * 跑一条兜底链：地址 × 模型逐个试，出图为止。
 *
 * 四家共用这一条链，因为踩过的坑是同一类：
 *   - 地址层面（403 业务空间拒访 / 401 / 404 路由不存在 / 5xx）→ 换地址；
 *   - 模型层面（`Model not exist`）→ 换模型，并且**回头问一次服务端目录**，
 *     把真实存在的名字接在梯队后面；
 *   - 参数层面（400 说尺寸）→ 原地换字段名或去掉尺寸再发一次；
 *   - 限流或其它参数错误 → 不兜底，原话直说。
 *
 * 失败不发图、不花钱，只花时间，所以 `MAX_ATTEMPTS` 兜住上限。
 */
async function runPlan(plan: ImagePlan, doFetch: typeof fetch, timeoutMs: number): Promise<ImageResult> {
  const wantedModel = plan.models[0]!;
  const first = plan.build(plan.endpoints[0]!, wantedModel);
  const failures: ChainFailure[] = [];
  /** 服务端列出来的生图模型；问过一次就不再问。 */
  let available: string[] = [];
  let asked = false;
  let sent = 0;

  for (const base of plan.endpoints) {
    for (let index = 0; index < plan.models.length; index += 1) {
      const model = plan.models[index]!;
      if (sent >= MAX_ATTEMPTS) break;
      let step = plan.build(base, model);
      sent += 1;
      let attempt = await postJson(step, doFetch, timeoutMs);

      // 400 上的补救：换尺寸字段名 / 去掉尺寸，最多补两次
      for (let fixed = 0; !attempt.res.ok && fixed < 2 && sent < MAX_ATTEMPTS; fixed += 1) {
        const repaired = repairStep(step, attempt.res.status, attempt.text);
        if (!repaired) break;
        step = repaired;
        sent += 1;
        attempt = await postJson(step, doFetch, timeoutMs);
      }

      const { res, text } = attempt;
      // 地址里就带着模型名（Gemini 的 /models/<名字>:generateContent）时，404 只能是「这个模型没有」
      const perModelRoute = /\/models\/[^/]+:/.test(step.url);
      if (res.ok) {
        const image = await readImagePayload(parseJson(text), doFetch, timeoutMs);
        return {
          ...image,
          endpoint: step.url,
          model,
          note: detourNote({ firstUrl: first.url, firstModel: wantedModel, url: step.url, model, failures }),
        };
      }

      const failure: ChainFailure = {
        url: step.url,
        model,
        status: res.status,
        reason: reasonOf(res.status, text, perModelRoute),
        snippet: text.replace(/\s+/g, ' ').slice(0, 80),
        kind: nextStepAfter(res.status, text, perModelRoute),
      };
      failures.push(failure);

      if (failure.kind === 'stop') throw classify(res.status, `${text}（请求地址 ${step.url}，模型 ${model}）`);
      // 这条地址整条不通，别再拿别的模型名去撞
      if (failure.kind === 'next-endpoint') break;

      /*
       * 模型名对不上：问一句这个地址上到底有哪些生图模型。
       *
       * 问出来的名字**排在梯队后面**，不是前面：梯队里那几个是验证过、也最便宜的写法，
       * 服务端目录里往往还有 `-pro` 这种更贵的同代模型。先按梯队试，全不行再往目录里试——
       * 既不会默默替人挑贵的那一档，账号目录变了也跟得上。
       */
      if (!asked) {
        asked = true;
        available = await plan.list(base);
        plan.models.push(...rankModels(available, plan.models));
      }
    }
  }
  throw chainFailure(failures, wantedModel, available);
}

/**
 * 四家的计划。
 *
 * 差异只有这几行：怎么拼地址与请求体、问目录时用哪个路径和鉴权头。
 * 千问多两条通道和公共域名兜底，其余三家一条地址——但都走 `runPlan`，兜底逻辑只有一份。
 */
function planFor(request: ImageRequest, preset: ImageProviderPreset, doFetch: typeof fetch): ImagePlan {
  const base = normalizeBaseUrl(preset.id, request.baseUrl, preset);
  const key = request.apiKey.trim();
  const wanted = request.model?.trim() || preset.model;
  const models = [wanted, ...MODEL_LADDER[preset.id].filter((name) => name !== wanted)];
  const bearer = { authorization: `Bearer ${key}` };

  if (preset.id === 'qwen') {
    return {
      provider: 'qwen',
      endpoints: qwenEndpoints(base, preset),
      models,
      build: (endpoint, model) => {
        const body = buildQwenBody(endpoint, model, request.prompt);
        return { url: body.url, headers: bearer, payload: body.payload };
      },
      list: (endpoint) =>
        listImageModels(`${originOf(endpoint)}/compatible-mode/v1`, bearer, /image|t2i|wanx?/i, doFetch),
    };
  }

  if (preset.id === 'gemini') {
    const headers = { 'x-goog-api-key': key };
    return {
      provider: 'gemini',
      endpoints: [base],
      models,
      build: (endpoint, model) => ({
        url: `${endpoint}/models/${encodeURIComponent(model)}:generateContent`,
        headers,
        payload: {
          contents: [{ role: 'user', parts: [{ text: request.prompt }] }],
          generationConfig: { responseModalities: ['IMAGE'] },
        },
      }),
      list: (endpoint) => listImageModels(endpoint, headers, /image|imagen|banana/i, doFetch),
    };
  }

  if (preset.id === 'seedream') {
    return {
      provider: 'seedream',
      endpoints: [base],
      models,
      build: (endpoint, model) => ({
        url: `${endpoint}/images/generations`,
        headers: bearer,
        payload: {
          model,
          prompt: request.prompt,
          /*
           * 方舟 seedream 5.0 / 4.5 最低 3,686,400 像素（2560×1440），
           * 1024² 只有它的四分之一，必被 400 打回。2048² ≈ 419 万，够了。
           * 真遇到「尺寸不收」的服务，`repairStep` 会去掉这一项让它用默认值。
           */
          size: '2048x2048',
          response_format: 'b64_json',
          watermark: false,
        },
      }),
      list: (endpoint) => listImageModels(endpoint, bearer, /seedream|doubao|image/i, doFetch),
    };
  }

  // openai
  return {
    provider: 'openai',
    endpoints: [base],
    models,
    build: (endpoint, model) => ({
      url: `${endpoint}/images/generations`,
      headers: bearer,
      payload: { model, prompt: request.prompt, size: '1024x1024', n: 1 },
    }),
    list: (endpoint) => listImageModels(endpoint, bearer, /gpt-image|dall-e/i, doFetch),
  };
}

/**
 * 生成一张图。
 *
 * 不排队：生图贵且慢，失败就把原因说清，让用户自己决定要不要再点一次。
 * 四家都走同一条兜底链（`runPlan`），差别只在 `planFor` 里的那几个字段。
 */
export async function generateImage(request: ImageRequest): Promise<ImageResult> {
  const preset = presetOf(request.provider);
  if (!preset) throw new ImageError('off', '生图未开启，或没有选供应商');
  if (!request.apiKey.trim()) throw new ImageError('no-key', `还没有填 ${preset.label.zh} 的 key`);

  const doFetch = request.fetchImpl ?? fetch;
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return await runPlan(planFor(request, preset, doFetch), doFetch, timeoutMs);
}

/**
 * 图片默认保存位置：用户自己的「图片」文件夹下开一个子目录。
 *
 * 为什么放这里而不是扩展的数据目录：这张图是**用户要拿出去用的东西**，属于他的文件，
 * 不该混进扩展的七天流水里；放图片夹他自己找得到、也随时能删。
 */
export function defaultSaveDir(): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? homedir();
  return join(home, 'Pictures', '精灵日签');
}

/**
 * 把图存到指定目录，同名覆盖（默认按日期命名，所以一天只有一张）。
 * 返回最终路径；目录建不出来或写不进去时抛错，调用方决定是提示还是忽略。
 */
export function saveImage(dir: string, date: string, bytes: Buffer, mime: string): string {
  const ext = mime.includes('jpeg') ? '.jpg' : mime.includes('webp') ? '.webp' : '.png';
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `${date}${ext}`);
  writeFileSync(target, bytes);
  return target;
}

/**
 * 在文件管理器里定位这张图（选中它，而不是只打开目录）。
 *
 * 这是**用户点「打开文件夹」时才会发生**的一次调用：扩展平时不碰任何进程。
 * 三个平台各一条命令；失败就返回 false，面板改成「图在 <路径>」让人自己去看。
 */
export function revealInFolder(file: string): boolean {
  try {
    const [command, args] =
      process.platform === 'win32'
        ? ['explorer.exe', ['/select,', file]]
        : process.platform === 'darwin'
          ? ['open', ['-R', file]]
          : ['xdg-open', [dirname(file)]];
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * 从当天这一签拼出 prompt。
 *
 * 原则：只说意象与气氛，不要文字（模型画文字一定糊）；风格固定，免得每天画风跳。
 */
export function buildPrompt(input: {
  tierLabel: string;
  tierId: string;
  poem: string;
  images: readonly string[];
  date: string;
}): string {
  const mood =
    input.tierId === 'daxiong' || input.tierId === 'xiaoxiong'
      ? 'quiet, restrained, weathered but gentle'
      : input.tierId === 'shangshang' || input.tierId === 'daji'
        ? 'bright, open, generous light'
        : 'calm, unhurried, ordinary day';
  const motifs = input.images.slice(0, 2).join('、');
  return [
    '一幅中式水墨小品，为一日的签作配图。',
    `气氛：${mood}；情绪与「${input.tierLabel}」相合，温柔克制，不喧哗。`,
    `取一两个意象即可：${motifs}。场景是极简的：屋檐、纸窗、一盏灯、水面、远山，留白要多。`,
    '风格：宣纸质感、淡墨与一点暖金，笔触松弛；构图偏散，视平线略低；不要人物正脸特写。',
    '不要出现任何文字、书法、印章、logo、水印、边框与 UI 元素。',
    '方形构图，安静，适合当一张独立的图看。',
  ].join('\n');
}
