/**
 * 通用 LLM OpenAI 兼容接口适配层
 * 统一处理：
 * - BaseURL 归一化（兼容 /v1、/api/v3、完整 /chat/completions 等）
 * - 本地免 Key 端点放行
 * - 火山引擎方舟 / 阿里百炼等无浏览器 CORS 域名的酒馆后端自动转发（/api/backends/chat-completions/...）
 * - Gemini / 推理模型参数差异适配
 * - 多格式响应提取、思考标签剥离以及模型列表解析
 */
import { authFetch, getFetchApi } from '../api.js';

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

export const REASONING_EFFORT_OPTIONS = [
    { value: 'default', label: '跟随模型默认（不传参数）' },
    { value: 'disabled', label: '关闭思考（极速 / 省 Token）' },
    { value: 'minimal', label: '极简思考（minimal）' },
    { value: 'low', label: '低强度思考（low）' },
    { value: 'medium', label: '中强度思考（medium）' },
    { value: 'high', label: '高强度深度思考（high）' },
    { value: 'auto', label: '自适应思考（auto，火山方舟）' }
];

const VALID_REASONING_EFFORTS = new Set(REASONING_EFFORT_OPTIONS.map(opt => opt.value));

const GEMINI_SAFETY_SETTINGS = [
    { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' }
];

// 已知服务端未开放浏览器 CORS 跨域头的云厂商域名，优先走酒馆 Node.js 后端转发
const KNOWN_NO_CORS_HOSTS = [
    'volces.com',
    'volcengine.com',
    'aliyuncs.com',
    'anthropic.com',
    'tencentcloudapi.com',
    'hunyuan.cloud.tencent.com',
    'baidubce.com',
    'minimax.chat',
    'minimaxi.com',
    'baichuan-ai.com'
];

// 运行期自动记住发生过 CORS/网络拦截的 origin，后续请求直接走酒馆后端免浪费预检
const corsBlockedOrigins = new Set();

/**
 * 拆分 URL 与查询参数/锚点，便于安全拼接路径
 * @param {string} rawUrl
 * @returns {{ base: string, suffix: string }}
 */
function splitUrlSuffix(rawUrl) {
    const trimmed = String(rawUrl || '').trim() || DEFAULT_BASE_URL;
    const match = trimmed.match(/^([^?#]+)([?#].*)?$/);
    if (!match) {
        return { base: DEFAULT_BASE_URL, suffix: '' };
    }
    return {
        base: match[1].replace(/\/+$/, ''),
        suffix: match[2] || ''
    };
}

/**
 * 归一化 API Base URL（剥离末尾 /chat/completions、/completions、/models 与多余斜杠）
 * 适用于传给酒馆后端 custom_url（酒馆会自动拼接 /chat/completions 或 /models）
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeBaseUrl(rawUrl) {
    let { base } = splitUrlSuffix(rawUrl);
    base = base
        .replace(/\/chat\/completions$/i, '')
        .replace(/\/completions$/i, '')
        .replace(/\/models$/i, '')
        .replace(/\/+$/, '');
    return base || DEFAULT_BASE_URL;
}

/**
 * 规范化 Chat Completions 请求地址
 * @param {string} baseUrl
 * @returns {string}
 */
export function normalizeChatCompletionsUrl(baseUrl) {
    const { base, suffix } = splitUrlSuffix(baseUrl);
    if (/\/chat\/completions$/i.test(base)) {
        return base + suffix;
    }
    return `${base}/chat/completions${suffix}`;
}

/**
 * 规范化 Models 列表请求地址
 * @param {string} baseUrl
 * @returns {string}
 */
export function normalizeModelsUrl(baseUrl) {
    let { base, suffix } = splitUrlSuffix(baseUrl);
    base = base
        .replace(/\/chat\/completions$/i, '')
        .replace(/\/completions$/i, '')
        .replace(/\/+$/, '');
    if (/\/models$/i.test(base)) {
        return base + suffix;
    }
    return `${base}/models${suffix}`;
}

/**
 * 判断是否为本地/局域网端点（如 Ollama / LM Studio / llama.cpp / vLLM）
 * @param {string} baseUrl
 * @returns {boolean}
 */
export function isLocalEndpoint(baseUrl) {
    try {
        const u = new URL(String(baseUrl || '').trim());
        const host = u.hostname.toLowerCase();
        if (
            host === 'localhost' ||
            host === '127.0.0.1' ||
            host === '0.0.0.0' ||
            host === '::1' ||
            host === '[::1]' ||
            host.endsWith('.local')
        ) {
            return true;
        }
        if (/^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
            return true;
        }
    } catch (_) {}
    return false;
}

/**
 * 判断该地址是否应优先通过酒馆 Node 后端代理转发（规避浏览器 CORS）
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function shouldPreferSTProxy(rawUrl) {
    try {
        const u = new URL(String(rawUrl || '').trim());
        if (corsBlockedOrigins.has(u.origin)) return true;
        const host = u.hostname.toLowerCase();
        return KNOWN_NO_CORS_HOSTS.some(domain => host === domain || host.endsWith('.' + domain));
    } catch (_) {
        return false;
    }
}

/**
 * 记录某个 origin 触发了浏览器 CORS/网络阻断
 * @param {string} rawUrl
 */
export function markOriginCorsBlocked(rawUrl) {
    try {
        const u = new URL(String(rawUrl || '').trim());
        corsBlockedOrigins.add(u.origin);
    } catch (_) {}
}

/**
 * 判断是否为浏览器网络/CORS 阻断错误（非用户主动取消）
 * @param {Error} err
 * @returns {boolean}
 */
export function isLikelyCorsOrNetworkError(err) {
    if (!err || err.name === 'AbortError') return false;
    const msg = String(err.message || '');
    return err instanceof TypeError || /failed to fetch|networkerror|load failed|cors|fetch/i.test(msg);
}

/**
 * 判断 API 配置是否需要强制填写 API Key
 * @param {string} baseUrl
 * @param {string} apiKey
 * @returns {boolean}
 */
export function hasValidApiKey(baseUrl, apiKey) {
    if (apiKey && String(apiKey).trim()) return true;
    return isLocalEndpoint(baseUrl);
}

/**
 * 构建通用请求头（空 Key 时不发送无效的 Authorization: Bearer ）
 * @param {string} apiKey
 * @param {boolean} [includeContentType=true]
 * @returns {Record<string, string>}
 */
export function buildAuthHeaders(apiKey, includeContentType = true) {
    const headers = {};
    if (includeContentType) {
        headers['Content-Type'] = 'application/json';
    }
    const key = String(apiKey || '').trim();
    if (key) {
        headers['Authorization'] = `Bearer ${key}`;
    }
    return headers;
}

/**
 * 构建传给 SillyTavern custom_include_headers 的 JSON/YAML 字符串
 * 用于在酒馆后端覆盖默认 Authorization 头
 * @param {string} apiKey
 * @returns {string}
 */
export function buildSTCustomIncludeHeaders(apiKey) {
    const key = String(apiKey || '').trim();
    if (!key) return '';
    return JSON.stringify({ Authorization: `Bearer ${key}` });
}

/**
 * 判断是否为 OpenAI 推理系列模型（通常限制 temperature / 使用 max_completion_tokens）
 * @param {string} model
 * @returns {boolean}
 */
export function isStrictReasoningModel(model) {
    const name = String(model || '').trim();
    const baseName = name.includes('/') ? name.split('/').pop() : name;
    return /^(o[134]($|[-_.])|gpt-5($|[-_.]))/i.test(baseName);
}

/**
 * 判断是否为 Gemini 系列模型
 * @param {string} model
 * @returns {boolean}
 */
export function isGeminiModel(model) {
    return /gemini/i.test(String(model || ''));
}

/**
 * 判断是否为火山引擎方舟（Volcengine Ark）端点或豆包/方舟接入点模型
 * @param {string} baseUrl
 * @param {string} [model='']
 * @returns {boolean}
 */
export function isVolcengineEndpoint(baseUrl, model = '') {
    try {
        const u = new URL(String(baseUrl || '').trim());
        const host = u.hostname.toLowerCase();
        if (
            host === 'volces.com' ||
            host.endsWith('.volces.com') ||
            host === 'volcengine.com' ||
            host.endsWith('.volcengine.com')
        ) {
            return true;
        }
    } catch (_) {}
    const m = String(model || '').trim().toLowerCase();
    const baseName = m.includes('/') ? m.split('/').pop() : m;
    return /^ep-\d/.test(baseName) || /doubao/i.test(baseName);
}

/**
 * 归一化思考强度枚举值
 * @param {string} effort
 * @returns {'default'|'disabled'|'minimal'|'low'|'medium'|'high'|'auto'}
 */
export function normalizeReasoningEffort(effort) {
    const val = String(effort || 'default').trim().toLowerCase();
    return VALID_REASONING_EFFORTS.has(val) ? val : 'default';
}

/**
 * 构建高兼容性的 Chat Completions 请求体
 * @param {object} params
 * @param {string} params.model
 * @param {Array<{role: string, content: any}>} params.messages
 * @param {number} [params.temperature]
 * @param {number} [params.maxTokens]
 * @param {boolean} [params.stream=false]
 * @param {string} [params.baseUrl='']
 * @param {string} [params.reasoningEffort='default']
 * @returns {object}
 */
export function buildChatCompletionBody({
    model,
    messages,
    temperature,
    maxTokens,
    stream = false,
    baseUrl = '',
    reasoningEffort = 'default'
}) {
    const body = {
        model,
        messages
    };

    const strictReasoning = isStrictReasoningModel(model);

    if (typeof temperature === 'number' && !strictReasoning) {
        body.temperature = temperature;
    }

    if (typeof maxTokens === 'number' && maxTokens > 0) {
        if (strictReasoning) {
            body.max_completion_tokens = maxTokens;
        } else {
            body.max_tokens = maxTokens;
        }
    }

    if (stream) {
        body.stream = true;
    }

    // 仅在 Gemini 模型上附加 safety_settings，防止火山/OpenAI/DeepSeek/Claude/严格中转站报 400
    if (isGeminiModel(model)) {
        body.safety_settings = GEMINI_SAFETY_SETTINGS;
    }

    // 思考强度参数（重点适配火山引擎方舟 thinking + reasoning_effort，同时兼容通用 OpenAI 推理模型）
    const effort = normalizeReasoningEffort(reasoningEffort);
    if (effort !== 'default') {
        const isVolc = isVolcengineEndpoint(baseUrl, model);
        if (isVolc) {
            if (effort === 'disabled') {
                body.thinking = { type: 'disabled' };
            } else if (effort === 'auto') {
                body.thinking = { type: 'auto' };
            } else if (effort === 'minimal') {
                // 豆包 Seed 系列以 reasoning_effort: 'minimal' 表示极简/跳过思考，避免与 thinking.type 冲突
                body.reasoning_effort = 'minimal';
            } else {
                // low / medium / high：组合显式开启思考与推理强度档位
                body.thinking = { type: 'enabled' };
                body.reasoning_effort = effort;
            }
        } else if (effort === 'disabled') {
            body.reasoning_effort = 'none';
        } else if (effort !== 'auto') {
            body.reasoning_effort = effort;
        }
    }

    return body;
}

/**
 * 构建 SillyTavern 后端 /api/backends/chat-completions/generate 转发请求体
 * @param {object} params
 * @param {string} params.baseUrl
 * @param {string} params.apiKey
 * @param {object} params.body - 标准 OpenAI 请求体
 * @returns {object}
 */
export function buildSTProxyGenerateBody({ baseUrl, apiKey, body }) {
    const proxyPayload = {
        chat_completion_source: 'custom',
        custom_url: normalizeBaseUrl(baseUrl),
        custom_include_headers: buildSTCustomIncludeHeaders(apiKey),
        model: body.model,
        messages: body.messages,
        stream: Boolean(body.stream)
    };

    if (typeof body.temperature === 'number') {
        proxyPayload.temperature = body.temperature;
    }
    if (typeof body.max_tokens === 'number') {
        proxyPayload.max_tokens = body.max_tokens;
    } else if (typeof body.max_completion_tokens === 'number') {
        proxyPayload.max_tokens = body.max_completion_tokens;
    }

    // 通过酒馆后端 custom_include_body 原样透传扩展字段（safety_settings / thinking / reasoning_effort）
    const customExtraBody = {};
    if (body.safety_settings) {
        customExtraBody.safety_settings = body.safety_settings;
    }
    if (body.thinking) {
        customExtraBody.thinking = body.thinking;
    }
    if (body.reasoning_effort) {
        customExtraBody.reasoning_effort = body.reasoning_effort;
    }
    if (Object.keys(customExtraBody).length > 0) {
        proxyPayload.custom_include_body = JSON.stringify(customExtraBody);
    }

    return proxyPayload;
}

/**
 * 根据上游 HTTP 400 报错内容，对 thinking / reasoning_effort 执行智能分级降级
 * 兼容不同代际火山方舟模型（Doubao-Seed-1.6/1.8/2.0、Doubao-1.5-thinking、DeepSeek-R1 与普通非思考模型）
 * @param {object} currentBody
 * @param {string} errorText
 * @param {string} baseUrl
 * @param {Set<string>} triedSignatures
 * @returns {object|null}
 */
export function getNextThinkingFallbackBody(currentBody, errorText, baseUrl, triedSignatures) {
    if (!currentBody || (!currentBody.thinking && !currentBody.reasoning_effort)) {
        return null;
    }
    const err = String(errorText || '');
    if (!/thinking|reasoning_effort|reasoning|invalid\s*parameter|invalid_request|unknown|unmarshal|unsupported|extra_forbidden|not\s*support/i.test(err)) {
        return null;
    }

    const isVolc = isVolcengineEndpoint(baseUrl, currentBody.model);
    const hasThinking = Boolean(currentBody.thinking);
    const hasEffort = Boolean(currentBody.reasoning_effort);
    const mentionsEffort = /reasoning_effort|reasoning\.effort/i.test(err);
    const mentionsThinking = /\bthinking\b/i.test(err);

    const candidates = [];

    if (hasThinking && hasEffort) {
        const onlyThinking = { ...currentBody };
        delete onlyThinking.reasoning_effort;
        const onlyEffort = { ...currentBody };
        delete onlyEffort.thinking;

        if (mentionsEffort && !mentionsThinking) {
            // 老款思考模型（如 Doubao-1.5-thinking / DeepSeek-R1）只认 thinking
            candidates.push(onlyThinking, onlyEffort);
        } else if (mentionsThinking && !mentionsEffort) {
            // 仅认 reasoning_effort 的模型/网关
            candidates.push(onlyEffort, onlyThinking);
        } else {
            candidates.push(onlyEffort, onlyThinking);
        }
    } else if (hasThinking && !hasEffort) {
        if (isVolc && currentBody.thinking?.type === 'disabled') {
            const minimalFallback = { ...currentBody, reasoning_effort: 'minimal' };
            delete minimalFallback.thinking;
            candidates.push(minimalFallback);
        }
    } else if (!hasThinking && hasEffort) {
        if (isVolc && currentBody.reasoning_effort === 'minimal') {
            const disabledFallback = { ...currentBody, thinking: { type: 'disabled' } };
            delete disabledFallback.reasoning_effort;
            candidates.push(disabledFallback);
        }
    }

    // 最终兜底：剥离所有思考控制参数，保证非思考模型也能正常出结果
    const stripped = { ...currentBody };
    delete stripped.thinking;
    delete stripped.reasoning_effort;
    candidates.push(stripped);

    for (const candidate of candidates) {
        const sig = JSON.stringify({ t: candidate.thinking || null, r: candidate.reasoning_effort || null });
        if (!triedSignatures.has(sig)) {
            triedSignatures.add(sig);
            return candidate;
        }
    }
    return null;
}

/**
 * 发送 Chat Completions 请求（内置酒馆后端无跨域自动转发 + 思考参数 400 智能分级降级）
 * - 已知无 CORS 域名（如火山引擎方舟、阿里百炼等）直接走 SillyTavern 后端 /api/backends/chat-completions/generate
 * - 其余地址优先直连；若触发浏览器 CORS / Failed to fetch，自动记住域名并透明切换酒馆后端转发
 * - 若因模型不支持某项思考参数（thinking / reasoning_effort）返回 400，按模型代际自动分级降级重试
 *
 * @param {object} params
 * @param {string} params.baseUrl
 * @param {string} params.apiKey
 * @param {object} params.body
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<Response>}
 */
export async function requestChatCompletion({ baseUrl, apiKey, body, signal = null }) {
    const directUrl = normalizeChatCompletionsUrl(baseUrl);
    const directHeaders = buildAuthHeaders(apiKey);
    const fetchApi = getFetchApi();

    const executeRequest = async (reqBody) => {
        const sendViaSTProxy = async () => {
            const proxyPayload = buildSTProxyGenerateBody({ baseUrl, apiKey, body: reqBody });
            return await authFetch('/api/backends/chat-completions/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(proxyPayload),
                signal
            });
        };

        const sendDirect = async () => {
            return await fetchApi(directUrl, {
                method: 'POST',
                headers: directHeaders,
                body: JSON.stringify(reqBody),
                signal
            });
        };

        if (shouldPreferSTProxy(baseUrl)) {
            try {
                const proxyRes = await sendViaSTProxy();
                // 若当前不在酒馆后端环境（如本地单测/独立调试导致 404），再尝试直连
                if (proxyRes.status !== 404) {
                    return proxyRes;
                }
            } catch (proxyErr) {
                if (proxyErr?.name === 'AbortError' || signal?.aborted) throw proxyErr;
                console.warn('[CharManager] [LLM] 酒馆后端转发失败，尝试浏览器直连:', proxyErr.message);
            }
            return await sendDirect();
        }

        try {
            return await sendDirect();
        } catch (directErr) {
            if (!isLikelyCorsOrNetworkError(directErr) || signal?.aborted) {
                throw directErr;
            }
            console.warn('[CharManager] [LLM] 浏览器直连被拦截（疑似 CORS），自动切换酒馆后端转发:', directErr.message);
            markOriginCorsBlocked(baseUrl);
            return await sendViaSTProxy();
        }
    };

    let activeBody = body;
    const triedSignatures = new Set([
        JSON.stringify({ t: activeBody?.thinking || null, r: activeBody?.reasoning_effort || null })
    ]);

    let res = await executeRequest(activeBody);

    // 针对 thinking / reasoning_effort 的 400 参数不兼容进行最多 2 次分级降级重试
    for (let retry = 0; retry < 2 && res.status === 400 && (activeBody?.thinking || activeBody?.reasoning_effort); retry++) {
        let errText = '';
        try {
            errText = typeof res.clone === 'function' ? await res.clone().text() : '';
        } catch (_) {}
        const fallbackBody = getNextThinkingFallbackBody(activeBody, errText, baseUrl, triedSignatures);
        if (!fallbackBody) break;

        console.warn('[CharManager] [LLM] 模型对当前思考强度参数返回 400，自动降级参数重试:', {
            thinking: fallbackBody.thinking || null,
            reasoning_effort: fallbackBody.reasoning_effort || null
        });
        activeBody = fallbackBody;
        res = await executeRequest(activeBody);
    }

    return res;
}

/**
 * 拉取 /models 列表（内置酒馆后端 /api/backends/chat-completions/status 无跨域自动转发）
 * @param {object} params
 * @param {string} params.baseUrl
 * @param {string} params.apiKey
 * @returns {Promise<Response>}
 */
export async function requestModelsList({ baseUrl, apiKey }) {
    const modelsUrl = normalizeModelsUrl(baseUrl);
    const directHeaders = buildAuthHeaders(apiKey, false);
    const fetchApi = getFetchApi();

    const sendViaSTProxy = async () => {
        return await authFetch('/api/backends/chat-completions/status', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: normalizeBaseUrl(baseUrl),
                custom_include_headers: buildSTCustomIncludeHeaders(apiKey)
            })
        });
    };

    const sendDirect = async () => {
        return await fetchApi(modelsUrl, {
            method: 'GET',
            headers: directHeaders
        });
    };

    if (shouldPreferSTProxy(baseUrl)) {
        try {
            const proxyRes = await sendViaSTProxy();
            if (proxyRes.status !== 404) {
                return proxyRes;
            }
        } catch (proxyErr) {
            console.warn('[CharManager] [LLM] 模型列表经酒馆后端转发失败，尝试直连:', proxyErr.message);
        }
        return await sendDirect();
    }

    try {
        return await sendDirect();
    } catch (directErr) {
        if (!isLikelyCorsOrNetworkError(directErr)) {
            throw directErr;
        }
        console.warn('[CharManager] [LLM] 拉取模型直连被 CORS 拦截，自动切换酒馆后端转发:', directErr.message);
        markOriginCorsBlocked(baseUrl);
        return await sendViaSTProxy();
    }
}

/**
 * 剥离思考模型输出的思维链标签（<think> / <thought> / <reasoning>）
 * @param {string} text
 * @returns {string}
 */
export function stripThinkingTags(text) {
    if (!text || typeof text !== 'string') return '';
    const cleaned = text
        .replace(/<(think|thought|reasoning)>[\s\S]*?<\/\1>/gi, '')
        .trim();

    if (/^<(think|thought|reasoning)>/i.test(cleaned) && !/<\/(think|thought|reasoning)>/i.test(cleaned)) {
        return '';
    }
    return cleaned;
}

/**
 * 归一化多模态/分段 content（字符串或 [{ type: 'text', text }] 数组）
 * @param {any} content
 * @returns {string}
 */
export function normalizeContentField(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map(part => {
                if (typeof part === 'string') return part;
                if (part && typeof part === 'object') {
                    if (part.type === 'thinking' || part.type === 'reasoning') return '';
                    if (typeof part.text === 'string') return part.text;
                    if (typeof part.content === 'string') return part.content;
                }
                return '';
            })
            .join('');
    }
    return '';
}

/**
 * 从非流式 Chat Completions JSON 中安全提取文本，并检测 200 OK 内嵌 error
 * @param {any} data
 * @returns {string}
 */
export function extractResponseText(data) {
    if (!data || typeof data !== 'object') {
        throw new Error('API 返回数据格式异常：响应体为空');
    }

    if (data.error) {
        const errMsg = typeof data.error === 'string'
            ? data.error
            : (data.error.message || JSON.stringify(data.error));
        throw new Error(`API 返回错误：${errMsg}`);
    }

    if (Array.isArray(data.choices) && data.choices.length > 0) {
        const first = data.choices[0];
        if (first?.message) {
            return normalizeContentField(first.message.content);
        }
        if (typeof first?.text === 'string') {
            return first.text;
        }
        if (first?.delta) {
            return normalizeContentField(first.delta.content) || first.delta.text || '';
        }
    }

    if (Array.isArray(data.content)) {
        return normalizeContentField(data.content);
    }

    if (Array.isArray(data.candidates) && data.candidates[0]?.content?.parts) {
        return data.candidates[0].content.parts
            .filter(p => !p.thought && typeof p.text === 'string')
            .map(p => p.text)
            .join('');
    }

    if (Array.isArray(data.choices) && data.choices.length === 0) {
        throw new Error('API 返回空 choices（可能被上游安全过滤拦截）');
    }

    throw new Error('API 返回数据格式异常：未找到有效文本内容');
}

/**
 * 从 /models 响应中提取模型 ID 列表
 * 兼容 OpenAI ({ data: [{ id }] })、Gemini/Ollama ({ models: [{ name|id }] })、以及纯数组
 * @param {any} data
 * @returns {string[]}
 */
export function extractModelsList(data) {
    let rawList = [];
    if (data && Array.isArray(data.data)) {
        rawList = data.data;
    } else if (data && Array.isArray(data.models)) {
        rawList = data.models;
    } else if (Array.isArray(data)) {
        rawList = data;
    }

    const ids = rawList
        .map(item => {
            if (typeof item === 'string') return item.trim();
            if (!item || typeof item !== 'object') return '';
            const rawId = item.id || item.name || item.model || '';
            return String(rawId).replace(/^models\//, '').trim();
        })
        .filter(Boolean);

    return [...new Set(ids)].sort();
}
