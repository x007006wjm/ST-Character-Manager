/**
 * 通用 LLM OpenAI 兼容接口适配层
 * 统一处理 BaseURL 归一化、本地免 Key 端点、Gemini/推理模型参数差异、
 * 多格式响应提取、思考标签剥离以及模型列表解析。
 */

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

const GEMINI_SAFETY_SETTINGS = [
    { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' }
];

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
 * 规范化 Chat Completions 请求地址
 * - 已以 /chat/completions 结尾：原样保留
 * - 其他地址：安全追加 /chat/completions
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
 * - 若用户填了完整 /chat/completions 或 /completions 地址，自动回退一级再拼 /models
 * - 若已以 /models 结尾，原样保留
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
 * 本地端点允许空 API Key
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
    } catch (_) {
        // 无法解析为标准 URL 时按非本地处理
    }
    return false;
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
 * 构建高兼容性的 Chat Completions 请求体
 * @param {object} params
 * @param {string} params.model
 * @param {Array<{role: string, content: any}>} params.messages
 * @param {number} [params.temperature]
 * @param {number} [params.maxTokens]
 * @param {boolean} [params.stream=false]
 * @returns {object}
 */
export function buildChatCompletionBody({ model, messages, temperature, maxTokens, stream = false }) {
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

    // 仅在 Gemini 模型上附加 safety_settings，防止 OpenAI / DeepSeek / Claude / 严格中转站报 400
    if (isGeminiModel(model)) {
        body.safety_settings = GEMINI_SAFETY_SETTINGS;
    }

    return body;
}

/**
 * 剥离思考模型输出的思维链标签（<think> / <thought> / <reasoning>）
 * @param {string} text
 * @returns {string}
 */
export function stripThinkingTags(text) {
    if (!text || typeof text !== 'string') return '';
    let cleaned = text
        .replace(/<(think|thought|reasoning)>[\s\S]*?<\/\1>/gi, '')
        .trim();

    // 若流截断导致开头存在未闭合的思考标签，且后面没有正文，直接返回空字符串避免误解析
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
                    // 跳过 thinking block，仅提取文本块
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

    // 兼容部分中转站在 HTTP 200 中返回 { error: ... }
    if (data.error) {
        const errMsg = typeof data.error === 'string'
            ? data.error
            : (data.error.message || JSON.stringify(data.error));
        throw new Error(`API 返回错误：${errMsg}`);
    }

    // 标准 OpenAI Chat Completions
    if (Array.isArray(data.choices) && data.choices.length > 0) {
        const first = data.choices[0];
        if (first?.message) {
            const text = normalizeContentField(first.message.content);
            return text;
        }
        if (typeof first?.text === 'string') {
            return first.text;
        }
        if (first?.delta) {
            return normalizeContentField(first.delta.content) || first.delta.text || '';
        }
    }

    // 兼容 Anthropic Messages 格式（部分代理直接透传）
    if (Array.isArray(data.content)) {
        return normalizeContentField(data.content);
    }

    // 兼容 Gemini 原生 candidates 格式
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
