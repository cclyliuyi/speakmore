// 语义向量与混合打分：默认纯本地零依赖轻量向量（512 维有符号特征哈希 + 概念重叠度），
// 也支持可选接入 OpenAI 兼容 /embeddings 接口并在出错时自动回退到本地。

export const LOCAL_EMBED_MODEL = "local-hash-v1";
export const LOCAL_EMBED_DIM = 512;
export const CLOUD_EMBED_BATCH_SIZE = 16;

const FATAL_CONFIG_STATUS = new Set([401, 403, 404]);
const FATAL_MODEL_MESSAGE = /model\s+(?:does not exist|not found|invalid|unsupported)|unsupported\s+model/i;
// 避免 Biome 报控制字符正则告警，按码点清理不可见控制字符
function stripControlChars(str) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f) {
      out += " ";
    } else {
      out += str[i];
    }
  }
  return out;
}

/**
 * 清洗单条待向量化文本：去掉控制字符与内嵌 base64 图片数据，压缩空白并截断到安全长度（防止触发云端 512 token 参数超限 400）。
 */
export function sanitizeEmbedInput(text, maxChars = 420) {
  let clean = String(text ?? "")
    .replace(/data:image\/[^;\s)]+;base64,[A-Za-z0-9+/=]+/gi, " ")
    .trim();
  clean = stripControlChars(clean).replace(/\s+/g, " ").trim();
  if ([...clean].length > maxChars) {
    clean = [...clean].slice(0, maxChars).join("").trim();
  }
  return clean || " ";
}

/**
 * 判断云端报错是否属于必须立刻中止并提示用户的致命配置错误（鉴权失败、模型不存在等），
 * 而输入超限 400 或限流 429 / 服务端 5xx 则交给上层退避重试或单条隔离。
 */
export function isFatalCloudConfigError(error) {
  const status = error?.status;
  if (FATAL_CONFIG_STATUS.has(status)) return true;
  if (status === 400) return FATAL_MODEL_MESSAGE.test(String(error?.message ?? ""));
  return false;
}

const EN_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "from",
  "are",
  "was",
  "were",
  "have",
  "has",
  "had",
  "will",
  "would",
  "could",
  "should",
  "can",
  "not",
  "but",
  "you",
  "your",
  "our",
  "they",
  "their",
  "into",
  "about",
  "just",
  "then",
  "than",
  "when",
  "what",
  "which",
  "who",
  "how",
  "why",
  "all",
  "any",
  "some",
  "more",
  "also",
  "very",
  "only",
]);

const ZH_STOPWORDS = new Set([
  "这个",
  "那个",
  "这些",
  "那些",
  "就是",
  "然后",
  "其实",
  "因为",
  "所以",
  "但是",
  "如果",
  "的话",
  "不是",
  "没有",
  "已经",
  "还是",
  "或者",
  "而且",
  "以及",
  "觉得",
  "应该",
  "可以",
  "需要",
  "一下",
  "时候",
  "什么",
  "怎么",
  "为什么",
  "我们",
  "你们",
  "他们",
  "自己",
  "东西",
  "事情",
  "地方",
  "感觉",
  "这样",
  "那样",
  "一个",
  "一些",
  "一种",
  "出来",
  "进去",
  "起来",
  "下去",
  "现在",
  "刚才",
  "今天",
  "明天",
  "昨天",
]);

const ZH_SINGLE_STOP = new Set([
  "的",
  "了",
  "和",
  "是",
  "在",
  "我",
  "你",
  "他",
  "她",
  "它",
  "们",
  "就",
  "也",
  "都",
  "要",
  "会",
  "有",
  "没",
  "不",
  "把",
  "被",
  "对",
  "为",
  "与",
  "及",
  "或",
  "啊",
  "嗯",
  "呃",
  "呢",
  "吧",
  "吗",
  "呀",
  "哦",
]);

function fnv1a(text, seed = 2166136261) {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

/**
 * 提取文本中的语义词元：英文/数字小写词 + 中文 2-gram / 3-gram（滤掉纯停用词与口头禅）。
 * @param {string} text
 * @returns {string[]}
 */
export function extractTerms(text) {
  if (typeof text !== "string" || text.trim() === "") return [];
  const normalized = text.toLowerCase();
  const terms = [];

  for (const match of normalized.matchAll(/[a-z0-9][a-z0-9._-]{1,40}/g)) {
    const token = match[0].replace(/^[._-]+|[._-]+$/g, "");
    if (token.length >= 2 && !EN_STOPWORDS.has(token)) terms.push(token);
  }

  for (const match of normalized.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = match[0];
    for (let i = 0; i <= seg.length - 2; i++) {
      const bi = seg.slice(i, i + 2);
      if (!ZH_STOPWORDS.has(bi) && !ZH_SINGLE_STOP.has(bi[0]) && !ZH_SINGLE_STOP.has(bi[1])) {
        terms.push(bi);
      }
    }
  }
  return terms;
}

/**
 * 纯本地零依赖轻量语义向量（有符号特征哈希 + L2 归一化）。
 * @param {string} text
 * @param {number} [dim]
 * @returns {Float32Array}
 */
export function localEmbed(text, dim = LOCAL_EMBED_DIM) {
  const vec = new Float32Array(dim);
  const terms = extractTerms(text);
  if (terms.length === 0) return vec;

  const counts = new Map();
  for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);

  for (const [term, count] of counts) {
    const weight = (1 + Math.log(count)) * (/^[a-z0-9]/.test(term) ? 1.4 : 1);
    const idx = fnv1a(term, 2166136261) % dim;
    const sign = (fnv1a(term, 374761393) & 1) === 0 ? 1 : -1;
    vec[idx] += sign * weight;
  }

  let normSq = 0;
  for (let i = 0; i < dim; i++) normSq += vec[i] * vec[i];
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < dim; i++) vec[i] *= inv;
  }
  return vec;
}

/** @param {Float32Array} a @param {Float32Array} b */
export function cosineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** @param {Float32Array} vec */
export function encodeVector(vec) {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

/** @param {Uint8Array | Buffer} bytes */
export function decodeVector(bytes) {
  if (!bytes || bytes.byteLength === 0) return new Float32Array(0);
  if (bytes.byteOffset % 4 === 0 && bytes.byteLength % 4 === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

/**
 * 计算综合相似度：本地模型结合向量余弦与概念覆盖度，减少无关口头词造成的伪命中。
 */
export function hybridScore(queryText, queryVec, docText, docVec, { mode = "local" } = {}) {
  const cos = cosineSimilarity(queryVec, docVec);
  if (mode !== "local") return cos;

  const qTerms = new Set(extractTerms(queryText));
  const dTerms = new Set(extractTerms(docText));
  if (qTerms.size === 0 || dTerms.size === 0) return 0;

  let shared = 0;
  for (const term of qTerms) {
    if (dTerms.has(term)) shared++;
  }
  if (shared < 2) return cos * 0.35;

  const overlap = shared / Math.min(qTerms.size, dTerms.size);
  return 0.5 * Math.max(0, cos) + 0.5 * overlap;
}

async function postEmbeddings({
  baseUrl,
  apiKey,
  model,
  input,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
  signal,
}) {
  const sanitizedInput = Array.isArray(input)
    ? input.map((item) => sanitizeEmbedInput(item))
    : sanitizeEmbedInput(input);
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/embeddings`;
  const timeout = AbortSignal.timeout(timeoutMs);
  const mergedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, input: sanitizedInput }),
    signal: mergedSignal,
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    // 非 JSON 报错按状态码说明
  }
  if (!response.ok) {
    const detail = payload?.error?.message || payload?.message || payload?.detail || "";
    const error = new Error(detail ? `HTTP ${response.status}：${detail}` : `HTTP ${response.status}`);
    error.status = response.status;
    const retryAfterSec = Number(response.headers?.get?.("retry-after"));
    if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      error.retryAfterMs = retryAfterSec * 1000;
    }
    throw error;
  }
  const list = payload?.data;
  if (!Array.isArray(list) || list.length === 0) throw new Error("embeddings 响应缺少 data");
  return list
    .slice()
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((entry) => new Float32Array(entry.embedding));
}

function redactKey(message, apiKey) {
  const raw = String(message ?? "未知错误");
  return apiKey ? raw.replaceAll(apiKey, "***") : raw;
}

const isAbortError = (error, signal) => Boolean(signal?.aborted || error?.name === "AbortError");

const abortError = (signal) =>
  signal?.reason instanceof Error ? signal.reason : Object.assign(new Error("Aborted"), { name: "AbortError" });

/**
 * 测试云端 Embedding API 连通性，返回向量维度与延迟，绝不在错误里泄露密钥。
 * @param {{ baseUrl?: string, apiKey?: string, model?: string, fetch?: typeof fetch, timeoutMs?: number }} options
 * @returns {Promise<{ ok: boolean, dim?: number, latencyMs?: number, model?: string, error?: string }>}
 */
export async function testCloudEmbedding({ baseUrl, apiKey, model, fetch = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const url = String(baseUrl ?? "").trim();
  const key = String(apiKey ?? "").trim();
  const modelName = String(model ?? "").trim();
  if (!url) return { ok: false, error: "请先填写 API 地址（Base URL）" };
  if (!modelName) return { ok: false, error: "请先填写 Embedding 模型名" };
  if (!key) return { ok: false, error: "请先填写 API Key" };

  const startedAt = performance.now();
  try {
    const [vec] = await postEmbeddings({
      baseUrl: url,
      apiKey: key,
      model: modelName,
      input: "ping",
      fetchImpl: fetch,
      timeoutMs,
    });
    if (!vec || vec.length === 0) return { ok: false, error: "返回的向量为空" };
    return {
      ok: true,
      dim: vec.length,
      latencyMs: Math.max(1, Math.round(performance.now() - startedAt)),
      model: modelName,
    };
  } catch (error) {
    return { ok: false, error: redactKey(error?.message ?? error, key) };
  }
}

/**
 * 装出一个统一向量器：默认用本地零依赖向量；如果给了云端配置，优先调 /embeddings，失败自动回退到本地。
 * @param {object} [options]
 * @param {{ baseUrl: string, apiKey: string, model: string, fetch?: typeof fetch, timeoutMs?: number } | null} [options.cloud]
 * @param {{ warn?: Function }} [options.log]
 */
export function createEmbedder({ cloud = null, log = null } = {}) {
  const local = {
    model: LOCAL_EMBED_MODEL,
    isLocal: true,
    async embed(text) {
      return { model: LOCAL_EMBED_MODEL, vec: localEmbed(text), isLocal: true };
    },
    async embedBatch(texts) {
      return texts.map((text) => ({ model: LOCAL_EMBED_MODEL, vec: localEmbed(text), isLocal: true }));
    },
  };

  if (!cloud?.baseUrl || !cloud?.apiKey || !cloud?.model) return local;

  const fetchImpl = cloud.fetch ?? globalThis.fetch;
  const timeoutMs = cloud.timeoutMs ?? 8000;

  return {
    model: cloud.model,
    isLocal: false,
    async embed(text, signal) {
      if (signal?.aborted) throw abortError(signal);
      try {
        const [vec] = await postEmbeddings({
          baseUrl: cloud.baseUrl,
          apiKey: cloud.apiKey,
          model: cloud.model,
          input: text,
          fetchImpl,
          timeoutMs,
          signal,
        });
        return { model: cloud.model, vec, isLocal: false };
      } catch (error) {
        if (isAbortError(error, signal)) throw error;
        log?.warn?.("memory_cloud_embed_fallback", { error: redactKey(error?.message ?? error, cloud.apiKey) });
        return { model: LOCAL_EMBED_MODEL, vec: localEmbed(text), isLocal: true };
      }
    },
    async embedBatch(texts, signalOrOptions) {
      if (texts.length === 0) return [];
      const signal =
        signalOrOptions && typeof signalOrOptions === "object" && "aborted" in signalOrOptions
          ? signalOrOptions
          : (signalOrOptions?.signal ?? null);
      const fallback =
        signalOrOptions && typeof signalOrOptions === "object" && "fallback" in signalOrOptions
          ? signalOrOptions.fallback !== false
          : true;
      if (signal?.aborted) throw abortError(signal);

      try {
        const results = [];
        for (let i = 0; i < texts.length; i += CLOUD_EMBED_BATCH_SIZE) {
          if (signal?.aborted) throw abortError(signal);
          const batch = texts.slice(i, i + CLOUD_EMBED_BATCH_SIZE);
          const vecs = await postEmbeddings({
            baseUrl: cloud.baseUrl,
            apiKey: cloud.apiKey,
            model: cloud.model,
            input: batch,
            fetchImpl,
            timeoutMs,
            signal,
          });
          if (vecs.length !== batch.length) throw new Error("embeddings 数量不匹配");
          for (const vec of vecs) results.push({ model: cloud.model, vec, isLocal: false });
        }
        return results;
      } catch (error) {
        if (isAbortError(error, signal)) throw error;
        const message = redactKey(error?.message ?? error, cloud.apiKey);
        if (!fallback) {
          const wrapped = new Error(message);
          if (error?.status) wrapped.status = error.status;
          throw wrapped;
        }
        log?.warn?.("memory_cloud_embed_batch_fallback", { error: message });
        return texts.map((text) => ({ model: LOCAL_EMBED_MODEL, vec: localEmbed(text), isLocal: true }));
      }
    },
  };
}
