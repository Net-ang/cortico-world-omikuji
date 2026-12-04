/**
 * 生图适配层的测试：四家协议解析、错误归一、prompt 组装。
 * 全部用假 fetch，不联网、不花钱。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPrompt, generateImage, ImageError, IMAGE_PROVIDERS, normalizeBaseUrl, presetOf } from '../src/imageapi.ts';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const B64 = PNG.toString('base64');

/** 造一个假 fetch：记录调用，按顺序返回给定的响应。 */
function fakeFetch(responses: Array<{ status?: number; body?: unknown; raw?: string; mime?: string; bytes?: Buffer }>) {
  const calls: Array<{ url: string; init: RequestInit & { body?: string } }> = [];
  const impl = (async (url: string, init: RequestInit & { body?: string }) => {
    calls.push({ url: String(url), init });
    const next = responses[calls.length - 1];
    if (!next) throw new Error(`多余的请求：${url}`);
    const status = next.status ?? 200;
    const text = next.raw ?? JSON.stringify(next.body ?? {});
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => next.mime ?? 'image/png' },
      text: async () => text,
      json: async () => JSON.parse(text) as unknown,
      arrayBuffer: async () => next.bytes ?? PNG,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

test('四家预设都在，且默认值合理', () => {
  assert.deepEqual(IMAGE_PROVIDERS.map((p) => p.id), ['openai', 'gemini', 'qwen', 'seedream']);
  for (const preset of IMAGE_PROVIDERS) {
    assert.ok(preset.baseUrl.startsWith('https://'), `${preset.id} 默认地址应是 https`);
    assert.ok(preset.model.length > 0);
    assert.ok(preset.hint.zh.length > 0 && preset.hint.en.length > 0, `${preset.id} 应有申请提示`);
  }
  assert.equal(presetOf('off'), null);
  // 方舟带日期的老名字已退场，默认必须换成现在的（2026 年这一代）
  assert.equal(presetOf('seedream')!.model, 'doubao-seedream-5-0-260128');
});

test('seedream：默认就给够像素（方舟 5.0 最低 368 万，1024² 必被拒）', async () => {
  const { impl, calls } = fakeFetch([{ body: { data: [{ b64_json: B64 }] } }]);
  await generateImage({ provider: 'seedream', apiKey: 'ark-key', prompt: 'p', fetchImpl: impl });
  assert.equal(calls[0]!.url, 'https://ark.cn-beijing.volces.com/api/v3/images/generations');
  const body = String(calls[0]!.init.body);
  assert.match(body, /"size":"2048x2048"/);
  assert.match(body, /"model":"doubao-seedream-5-0-260128"/);
  assert.doesNotMatch(body, /3-0-t2i-250415/, '退了的老名字不该是第一枪');
});

test('seedream：400 说像素不够时，摘掉 size 让服务商用默认值重发', async () => {
  const { impl, calls } = fakeFetch([
    { status: 400, raw: '{"error":{"code":"InvalidParameter","message":"image size is too small, minimum 3686400 pixels"}}' },
    { body: { data: [{ b64_json: B64 }] } },
  ]);
  const out = await generateImage({ provider: 'seedream', apiKey: 'ark-key', prompt: 'p', fetchImpl: impl });
  assert.equal(calls.length, 2);
  assert.match(String(calls[0]!.init.body), /"size":/);
  assert.doesNotMatch(String(calls[1]!.init.body), /"size":/, '第二次不带尺寸');
  assert.deepEqual(out.bytes, PNG);
});

test('openai：模型名不存在时问 /models，用账号里真有的那个', async () => {
  const notFound = { status: 404, raw: '{"error":{"code":"model_not_found","message":"The model does not exist"}}' } as const;
  const { impl, calls } = fakeFetch([
    notFound, // gpt-image-1
    { body: { data: [{ id: 'gpt-image-1.5' }, { id: 'gpt-4o' }, { id: 'dall-e-3' }] } },
    notFound, // 梯队：gpt-image-1-mini
    notFound, // 梯队：dall-e-3（目录里也有，去重后不重复试）
    { body: { data: [{ b64_json: B64 }] } }, // 目录里的 gpt-image-1.5
  ]);
  const out = await generateImage({ provider: 'openai', apiKey: 'sk-test', prompt: 'p', fetchImpl: impl });
  assert.equal(calls[1]!.url, 'https://api.openai.com/v1/models', '问目录用同一家的 /models');
  assert.equal((calls[1]!.init.headers as Record<string, string>).authorization, 'Bearer sk-test');
  assert.match(String(calls[2]!.init.body), /"model":"gpt-image-1-mini"/, '梯队排在目录前面');
  assert.match(String(calls[4]!.init.body), /"model":"gpt-image-1\.5"/, '梯队全不行，才用目录里版本最高的那个');
  assert.equal(out.model, 'gpt-image-1.5');
  assert.match(String(out.note), /gpt-image-1\.5/);
});

test('gemini：模型名换代数得认 /models 的 {models:[{name}]} 形状与 x-goog-api-key', async () => {
  const { impl, calls } = fakeFetch([
    { status: 404, raw: '{"error":{"status":"NOT_FOUND","message":"models/gemini-2.5-flash-image is not found"}}' },
    { body: { models: [
      { name: 'models/gemini-3-pro-image-preview' },
      { name: 'models/gemini-3-flash-image' },
      { name: 'models/gemini-3-pro' },
    ] } },
    // 梯队里那两个也不行
    { status: 404, raw: '{"error":{"status":"NOT_FOUND","message":"not found"}}' },
    { status: 404, raw: '{"error":{"status":"NOT_FOUND","message":"not found"}}' },
    { body: { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: B64 } }] } }] } },
  ]);
  const out = await generateImage({ provider: 'gemini', apiKey: 'g-key', prompt: 'p', fetchImpl: impl });
  assert.equal(calls[1]!.url, 'https://generativelanguage.googleapis.com/v1beta/models');
  assert.equal((calls[1]!.init.headers as Record<string, string>)['x-goog-api-key'], 'g-key');
  assert.match(out.model!, /image/, '落到的必须是生图模型，不能是纯文本的 gemini-3-pro');
  assert.deepEqual(out.bytes, PNG);
});

test('openai：从 data[0].b64_json 取图', async () => {
  const { impl, calls } = fakeFetch([{ body: { data: [{ b64_json: B64 }] } }]);
  const out = await generateImage({ provider: 'openai', apiKey: 'sk-test', prompt: 'p', fetchImpl: impl });
  assert.deepEqual(out.bytes, PNG);
  assert.equal(calls[0]!.url, 'https://api.openai.com/v1/images/generations');
  assert.match(String(calls[0]!.init.headers && (calls[0]!.init.headers as Record<string, string>).authorization), /Bearer sk-test/);
  assert.match(String(calls[0]!.init.body), /"model":"gpt-image-1"/);
});

test('gemini：从 candidates.parts[].inlineData 取图，用 x-goog-api-key', async () => {
  const { impl, calls } = fakeFetch([
    { body: { candidates: [{ content: { parts: [{ text: '…' }, { inlineData: { mimeType: 'image/png', data: B64 } }] } }] } },
  ]);
  const out = await generateImage({ provider: 'gemini', apiKey: 'g-key', prompt: 'p', fetchImpl: impl });
  assert.deepEqual(out.bytes, PNG);
  assert.match(calls[0]!.url, /:generateContent$/);
  assert.equal((calls[0]!.init.headers as Record<string, string>)['x-goog-api-key'], 'g-key');
});

test('qwen：先拿到图片 URL，再取一次字节', async () => {
  const { impl, calls } = fakeFetch([
    { body: { output: { choices: [{ message: { content: [{ image: 'https://example.test/a.png' }] } }] } } },
    { raw: '', mime: 'image/png' },
  ]);
  const out = await generateImage({ provider: 'qwen', apiKey: 'q-key', prompt: 'p', fetchImpl: impl });
  assert.deepEqual(out.bytes, PNG);
  assert.equal(calls.length, 2, '应当再取一次图片');
  assert.equal(calls[1]!.url, 'https://example.test/a.png');
  assert.match(String(calls[0]!.init.body), /"model":"qwen-image"/);
});

test('seedream：b64 与 url 两种返回都认', async () => {
  const b64 = fakeFetch([{ body: { data: [{ b64_json: B64 }] } }]);
  assert.deepEqual((await generateImage({ provider: 'seedream', apiKey: 'k', prompt: 'p', fetchImpl: b64.impl })).bytes, PNG);

  const url = fakeFetch([{ body: { data: [{ url: 'https://example.test/b.png' }] } }, { raw: '', mime: 'image/png' }]);
  const out = await generateImage({ provider: 'seedream', apiKey: 'k', prompt: 'p', fetchImpl: url.impl });
  assert.deepEqual(out.bytes, PNG);
  assert.equal(out.mime, 'image/png');
});

test('落盘用的 MIME 按字节认，不信响应头', async () => {
  // 真机上见过：OSS 给的是 JPEG，响应头却写 image/png（反过来也见过）
  const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex');
  const { impl } = fakeFetch([{ body: { data: [{ url: 'https://example.test/c.png' }] } }, { raw: '', mime: 'image/png', bytes: jpeg }]);
  const out = await generateImage({ provider: 'seedream', apiKey: 'k', prompt: 'p', fetchImpl: impl });
  assert.equal(out.mime, 'image/jpeg', '响应头说是 png，字节是 JPEG，要按字节走');
});

test('自填根地址与模型会覆盖预设', async () => {
  const { impl, calls } = fakeFetch([{ body: { data: [{ b64_json: B64 }] } }]);
  await generateImage({
    provider: 'openai',
    baseUrl: 'https://gateway.test/v1/',
    model: 'my-image-model',
    apiKey: 'k',
    prompt: 'p',
    fetchImpl: impl,
  });
  assert.equal(calls[0]!.url, 'https://gateway.test/v1/images/generations', '尾部斜杠要去掉');
  assert.match(String(calls[0]!.init.body), /"model":"my-image-model"/);
});

test('错误归一：401/429/400 各归一类，且都带原文片段', async () => {
  const cases: Array<[number, ImageError['kind']]> = [
    [401, 'auth'],
    [429, 'rate'],
    [400, 'rejected'],
    [500, 'network'],
  ];
  for (const [status, kind] of cases) {
    const { impl } = fakeFetch([{ status, raw: '{"error":{"message":"nope"}}' }]);
    await assert.rejects(
      generateImage({ provider: 'openai', apiKey: 'k', prompt: 'p', fetchImpl: impl }),
      (error: unknown) => error instanceof ImageError && error.kind === kind && error.message.includes('nope'),
    );
  }
});

test('没 key / 没选供应商 / 返回里没图，都有明确归类', async () => {
  await assert.rejects(
    generateImage({ provider: 'openai', apiKey: '   ', prompt: 'p' }),
    (e: unknown) => e instanceof ImageError && e.kind === 'no-key',
  );
  await assert.rejects(
    generateImage({ provider: 'off', apiKey: 'k', prompt: 'p' }),
    (e: unknown) => e instanceof ImageError && e.kind === 'off',
  );
  const { impl } = fakeFetch([{ body: { data: [] } }]);
  await assert.rejects(
    generateImage({ provider: 'openai', apiKey: 'k', prompt: 'p', fetchImpl: impl }),
    (e: unknown) => e instanceof ImageError && e.kind === 'shape',
  );
});

test('超时归为 timeout', async () => {
  const impl = ((_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as unknown as typeof fetch;
  await assert.rejects(
    generateImage({ provider: 'openai', apiKey: 'k', prompt: 'p', timeoutMs: 20, fetchImpl: impl }),
    (e: unknown) => e instanceof ImageError && e.kind === 'timeout',
  );
});

test('prompt：带档位气氛、意象，并明确不要文字', () => {
  const bad = buildPrompt({ tierLabel: '大凶', tierId: 'daxiong', poem: '风急莫张帆', images: ['炉', '帆', '山'], date: '2026-11-26' });
  assert.match(bad, /quiet, restrained/);
  assert.match(bad, /炉、帆/, '只取前两个意象');
  assert.match(bad, /不要出现任何文字/);

  const good = buildPrompt({ tierLabel: '上上签', tierId: 'shangshang', poem: '云开见月', images: ['舟'], date: '2026-11-26' });
  assert.match(good, /bright, open/);
  for (const prompt of [bad, good]) {
    assert.doesNotMatch(prompt, /2026-11-26/, 'prompt 里不要塞日期，免得模型画出来');
  }
});


test('千问：填兼容模式地址就直接走 /images/generations', async () => {
  const base = 'https://llm-xxxxxxxx.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  const { impl, calls } = fakeFetch([{ body: { data: [{ b64_json: B64 }] } }]);
  const out = await generateImage({ provider: 'qwen', baseUrl: base, apiKey: 'sk-ws-x', prompt: 'p', fetchImpl: impl });
  assert.equal(calls[0]!.url, `${base}/images/generations`);
  assert.match(String(calls[0]!.init.body), /"model":"qwen-image"/);
  assert.deepEqual(out.bytes, PNG);
});

test('千问：兼容通道报 Model not exist 时，先在同一个地址上换模型名', async () => {
  const base = 'https://llm-xxxxxxxx.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  const { impl, calls } = fakeFetch([
    { status: 404, raw: '{"code":"InvalidParameter","message":"Model not exist."}' },
    // 问服务端「你这儿有哪些生图模型」：只列出梯队里已经有的名字，次序照旧走梯队
    { body: { data: [{ id: 'qwen-image-3.0' }, { id: 'qwen3.8-flash' }] } },
    { body: { data: [{ b64_json: B64 }] } },
  ]);
  const out = await generateImage({ provider: 'qwen', baseUrl: base, apiKey: 'sk-ws-x', prompt: 'p', fetchImpl: impl });
  assert.equal(calls.length, 3, '应当是：老模型名不存在 → 问目录 → 同一个地址换模型 → 出图');
  assert.match(calls[1]!.url, /\/compatible-mode\/v1\/models$/, '模型名对不上时问一句服务端目录');
  assert.equal(calls[2]!.url, `${base}/images/generations`, '换模型不该换地址');
  assert.match(String(calls[2]!.init.body), /"model":"qwen-image-3\.0"/);
  assert.deepEqual(out.bytes, PNG);
  assert.equal(out.model, 'qwen-image-3.0');
  assert.match(String(out.note), /在你账号里没有/, '换过模型要说清');
});

test('千问：梯队全试完，才去试服务端目录里列出的模型', async () => {
  const base = 'https://llm-xxxxxxxx.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  const notExist = { status: 404, raw: '{"code":"InvalidParameter","message":"Model not exist."}' } as const;
  const { impl, calls } = fakeFetch([
    notExist, // qwen-image
    // 问目录：梯队里没有的新名字
    { body: { data: [
      { id: 'qwen3.8-flash' },
      { id: 'wan2.7-image' },
      { id: 'qwen-image-4.0' },
      { id: 'z-image-turbo' },
    ] } },
    notExist, // qwen-image-3.0
    notExist, // qwen-image-2.0
    notExist, // qwen-image-plus
    { body: { data: [{ b64_json: B64 }] } },
  ]);
  const out = await generateImage({ provider: 'qwen', baseUrl: base, apiKey: 'sk-ws-x', prompt: 'p', fetchImpl: impl });
  assert.match(calls[1]!.url, /\/compatible-mode\/v1\/models$/, '模型名对不上时问一句服务端目录');
  assert.match(String(calls[2]!.init.body), /"model":"qwen-image-3\.0"/, '梯队排在目录前面（已验过、也更便宜）');
  assert.equal(out.model, 'qwen-image-4.0', '梯队全不行才轮到目录里的新模型，同系里挑版本最高的');
  assert.match(String(calls[5]!.init.body), /"model":"qwen-image-4\.0"/);
});

test('千问：服务端也没有生图模型时，报错把能用的名字列出来', async () => {
  const base = 'https://llm-xxxxxxxx.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  /** 一直「没有这个模型」的假服务端；问目录时只回一个梯队里已有的名字。 */
  const respond = (status: number, body: unknown): Response => {
    const text = JSON.stringify(body);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => 'application/json' },
      text: async () => text,
      json: async () => body,
      arrayBuffer: async () => PNG,
    } as unknown as Response;
  };
  const impl = (async (url: string) => (String(url).endsWith('/models')
    ? respond(200, { data: [{ id: 'qwen-image-3.0' }, { id: 'qwen3.8-flash' }] })
    : respond(404, { code: 'InvalidParameter', message: 'Model not exist.' }))) as unknown as typeof fetch;

  await assert.rejects(
    generateImage({ provider: 'qwen', baseUrl: base, apiKey: 'sk-ws-x', prompt: 'p', fetchImpl: impl }),
    (error: unknown) => {
      if (!(error instanceof ImageError)) return false;
      assert.match(error.message, /服务端现在有的生图模型是：qwen-image-3\.0/, '报错里要有能用的名字');
      return true;
    },
  );
});

test('千问：兼容通道 400 说 image_size 时换字段名再发一次', async () => {
  const base = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  const { impl, calls } = fakeFetch([
    { status: 400, raw: '{"error":{"message":"size is not supported, use image_size"}}' },
    { body: { data: [{ b64_json: B64 }] } },
  ]);
  const out = await generateImage({ provider: 'qwen', baseUrl: base, apiKey: 'k', prompt: 'p', fetchImpl: impl });
  assert.equal(calls.length, 2, '同一个地址同一个模型，只换尺寸字段名');
  assert.match(String(calls[0]!.init.body), /"size":/);
  assert.match(String(calls[1]!.init.body), /"image_size":/);
  assert.doesNotMatch(String(calls[1]!.init.body), /"size":/);
  assert.deepEqual(out.bytes, PNG);
});

test('千问：业务空间专属域名被拒（403 access denied）时自动改用公共域名', async () => {
  const base = 'https://llm-9xjibq9iaylghepy.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  const { impl, calls } = fakeFetch([
    { status: 403, raw: '{"error":{"message":"Workspace endpoint access denied.","type":"access_denied","code":"access_denied"}}' },
    { status: 403, raw: '{"code":"Endpoint.AccessDenied","message":"Workspace endpoint access denied."}' },
    { status: 404, raw: '{"code":"InvalidParameter","message":"Model not exist."}' },
    { body: { data: [{ id: 'qwen-image-3.0' }] } },
    { body: { output: { choices: [{ message: { content: [{ image: 'https://example.test/fixed.png' }] } }] } } },
    { raw: '', mime: 'image/png' },
  ]);
  const out = await generateImage({ provider: 'qwen', baseUrl: base, apiKey: 'sk-ws-x', prompt: 'p', fetchImpl: impl });

  assert.equal(calls[0]!.url, `${base}/images/generations`, '先按你填的地址发');
  assert.match(calls[1]!.url, /llm-9xjibq9iaylghepy.*\/api\/v1\/services\/aigc/, '同 host 换原生通道');
  assert.equal(
    calls[2]!.url,
    'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
    '403 之后退到公共域名的原生通道',
  );
  assert.match(calls[3]!.url, /\/compatible-mode\/v1\/models$/, '模型不存在时先问目录');
  assert.equal(calls[4]!.url, calls[2]!.url, '再在同一个地址上换模型');
  assert.match(String(calls[4]!.init.body), /"model":"qwen-image-3\.0"/);
  assert.equal(calls[5]!.url, 'https://example.test/fixed.png');
  assert.deepEqual(out.bytes, PNG);
  assert.equal(out.endpoint, calls[2]!.url);
  assert.match(String(out.note), /你填的地址没通/, '顺带告诉人这次换了地址');
  assert.match(String(out.note), /业务空间专属域名/);
});

test('千问：一条地址整条不通就不再拿别的模型名去撞', async () => {
  const base = 'https://llm-xxxxxxxx.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  const { impl, calls } = fakeFetch([
    { status: 403, raw: '{"message":"Workspace endpoint access denied."}' },
    { status: 403, raw: '{"message":"Workspace endpoint access denied."}' },
    { status: 403, raw: '{"message":"Workspace endpoint access denied."}' },
    { status: 403, raw: '{"message":"Workspace endpoint access denied."}' },
  ]);
  await assert.rejects(
    generateImage({ provider: 'qwen', baseUrl: base, apiKey: 'sk-ws-x', prompt: 'p', fetchImpl: impl }),
    (error: unknown) => {
      if (!(error instanceof ImageError)) return false;
      assert.equal(error.kind, 'auth');
      assert.equal(calls.length, 4, '四条地址各试一次就够，别按模型名把地址撞四遍');
      assert.match(error.message, /试了 4 次都没出图/);
      assert.match(error.message, /生图根地址/, '要告诉人能怎么改');
      return true;
    },
  );
});

test('千问：限流不打转，直接归一为 rate', async () => {
  const { impl, calls } = fakeFetch([{ status: 429, raw: '{"message":"Requests rate limit exceeded"}' }]);
  await assert.rejects(
    generateImage({ provider: 'qwen', apiKey: 'k', prompt: 'p', fetchImpl: impl }),
    (e: unknown) => e instanceof ImageError && e.kind === 'rate',
  );
  assert.equal(calls.length, 1, '限流换地址也一样，别继续试');
});

test('千问：留空根地址走公共域名的原生通道', async () => {
  const { impl, calls } = fakeFetch([
    { body: { output: { choices: [{ message: { content: [{ image: 'https://example.test/c.png' }] } }] } } },
    { raw: '' },
  ]);
  await generateImage({ provider: 'qwen', apiKey: 'k', prompt: 'p', fetchImpl: impl });
  assert.equal(calls[0]!.url, 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
});

test('千问：根地址只填域名时补 /api/v1，且不会把 compatible-mode 改写掉', () => {
  const qwen = presetOf('qwen')!;
  assert.equal(normalizeBaseUrl('qwen', 'https://dashscope.aliyuncs.com', qwen), 'https://dashscope.aliyuncs.com/api/v1');
  const compat = 'https://w.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  assert.equal(normalizeBaseUrl('qwen', compat, qwen), compat, '兼容地址必须原样保留');
  assert.equal(normalizeBaseUrl('qwen', `${compat}/images/generations`, qwen), compat, '去掉误粘的端点后缀');
});
