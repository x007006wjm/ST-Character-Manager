/**
 * 流式传输解析工具模块
 * 提供 SSE 解析、增量 JSON 解析、思考标签剥离、错误类型定义
 */
import { normalizeContentField, stripThinkingTags } from './llm-api.js';

// ==================== 错误类型定义 ====================

export const StreamingErrorTypes = {
    PARSE_INCOMPLETE: 'parse_incomplete',    // JSON 未闭合
    SSE_PARSE_ERROR: 'sse_parse_error',       // SSE 行解析失败
    NETWORK_ERROR: 'network_error',           // 网络中断
    CANCELLED: 'cancelled'                    // 用户取消
};

// ==================== 解析器状态类 ====================

/**
 * 流式解析器状态
 * 用于跨 chunk 累积数据
 */
export class StreamingParserState {
    constructor() {
        this.buffer = '';             // 未处理的文本缓冲
        this.braceDepth = 0;          // 当前花括号深度
        this.inString = false;        // 是否在字符串内
        this.escapeNext = false;      // 下一个字符是否转义
        this.completeObjects = [];    // 已完成的对象
        this.incompleteKeys = [];     // 未完成的 key
        this.markdownCleaned = false; // 是否已清理开头的 markdown 标记
        this.hasMarkdownBlock = false;// 响应是否包含 markdown 代码块
        this.inThinkingBlock = false; // 当前是否处于 <think>/<thought> 块内
        this.thinkingTag = null;      // 当前正在等待闭合的思考标签名
    }
}

// ==================== SSE 解析工具 ====================

/**
 * 解析 SSE 数据行（兼容 LF 与 CRLF）
 * @param {string} buffer - 原始缓冲区
 * @param {boolean} [flush=false] - 流结束时是否把剩余尾部也作为最后一行输出
 * @returns {{ lines: string[], remaining: string }}
 */
export function parseSSELines(buffer, flush = false) {
    const lines = [];
    let remaining = buffer;

    while (true) {
        const lineEnd = remaining.indexOf('\n');
        if (lineEnd === -1) break;

        const line = remaining.slice(0, lineEnd).replace(/\r$/, '').trim();
        remaining = remaining.slice(lineEnd + 1);

        if (line) lines.push(line);
    }

    if (flush && remaining.trim()) {
        lines.push(remaining.replace(/\r$/, '').trim());
        remaining = '';
    }

    return { lines, remaining };
}

/**
 * 解析单个 SSE 行（兼容带空格 `data: ` 与无空格 `data:`）
 * @param {string} line - SSE 行
 * @returns {{ type: 'data'|'done'|'ignore', content?: string }}
 */
export function parseSSELine(line) {
    if (!line || line.startsWith(':')) {
        return { type: 'ignore' };
    }
    if (/^data:\s*\[DONE\]\s*$/i.test(line)) {
        return { type: 'done' };
    }
    const match = line.match(/^data:\s?(.*)$/);
    if (match) {
        return { type: 'data', content: match[1] };
    }
    return { type: 'ignore' };
}

/**
 * 提取 SSE 内容中的文本
 * 兼容：
 * - 标准 OpenAI choices[0].delta.content（字符串或分段数组）
 * - DeepSeek/推理模型 delta.reasoning_content（安全跳过不报错）
 * - 部分中转站 choices[0].delta.text / choices[0].message.content
 * - Anthropic SSE content_block_delta
 * - 流内嵌 { error: { message } } 立即抛出可读错误
 *
 * @param {string} data - SSE data 内容
 * @param {boolean} debugMode - 是否启用调试模式
 * @returns {string|null} - 提取的文本，失败或跳过返回 null
 */
export function extractSSEContent(data, debugMode = false) {
    if (!data || !data.trim()) return null;
    let parsed;
    try {
        parsed = JSON.parse(data);
    } catch (e) {
        if (debugMode) {
            console.warn('[CharManager] [StreamingParser] SSE 内容解析失败:', data.slice(0, 100), e.message);
        }
        return null;
    }

    if (!parsed || typeof parsed !== 'object') return null;

    // 检测中转站流内错误事件
    if (parsed.error) {
        const msg = typeof parsed.error === 'string'
            ? parsed.error
            : (parsed.error.message || JSON.stringify(parsed.error));
        throw new Error(`流式响应返回错误：${msg}`);
    }

    // 标准 OpenAI Chat Completions delta
    const choice = parsed.choices?.[0];
    if (choice) {
        if (choice.delta) {
            const content = normalizeContentField(choice.delta.content);
            if (content) return content;
            if (typeof choice.delta.text === 'string' && choice.delta.text) {
                return choice.delta.text;
            }
            // reasoning_content / reasoning 阶段安全跳过
            return null;
        }
        if (choice.message) {
            const content = normalizeContentField(choice.message.content);
            if (content) return content;
        }
        if (typeof choice.text === 'string' && choice.text) {
            return choice.text;
        }
    }

    // 兼容 Anthropic SSE content_block_delta
    if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta' && typeof parsed.delta.text === 'string') {
        return parsed.delta.text;
    }

    return null;
}

// ==================== 思考块与 JSON 清理工具 ====================

/**
 * 增量过滤流式缓冲中的 <think>/<thought>/<reasoning> 块
 * @param {StreamingParserState} state
 * @param {boolean} isDone
 */
function stripThinkingFromStateBuffer(state, isDone = false) {
    if (!state.buffer) return;

    // 先清理所有已经闭合的完整思考块
    state.buffer = state.buffer.replace(/<(think|thought|reasoning)>[\s\S]*?<\/\1>/gi, '');

    // 检查是否存在尚未闭合的开头思考标签
    const openMatch = state.buffer.match(/<(think|thought|reasoning)>/i);
    if (openMatch) {
        state.inThinkingBlock = true;
        state.thinkingTag = openMatch[1].toLowerCase();
        if (isDone) {
            // 结束时仍未闭合，丢弃未闭合思考片段保留其前内容
            state.buffer = state.buffer.slice(0, openMatch.index);
            state.inThinkingBlock = false;
            state.thinkingTag = null;
        }
    } else {
        state.inThinkingBlock = false;
        state.thinkingTag = null;
    }
}

/**
 * 清理 JSON 文本（剥离思考标签、移除 markdown 代码块、提取最外层 JSON）
 * @param {string} text - 原始文本
 * @returns {string}
 */
export function cleanJsonText(text) {
    if (!text) return '';
    let cleanText = stripThinkingTags(text).trim();

    // 优先提取 ```json ... ``` 或 ``` ... ``` 代码块内容
    const fenceMatch = cleanText.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenceMatch && fenceMatch[1]) {
        cleanText = fenceMatch[1].trim();
    } else {
        if (/^```json/i.test(cleanText)) {
            cleanText = cleanText.replace(/^```json\s*/i, '').trimStart();
        } else if (cleanText.startsWith('```')) {
            cleanText = cleanText.slice(3).trimStart();
        }
        if (cleanText.endsWith('```')) {
            cleanText = cleanText.slice(0, -3).trimEnd();
        }
    }

    // 若前后仍夹杂说明性自然语言，定位最外层 JSON 边界
    if (!cleanText.startsWith('{') && !cleanText.startsWith('[')) {
        const firstBrace = cleanText.indexOf('{');
        const firstBracket = cleanText.indexOf('[');
        if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
            const lastBrace = cleanText.lastIndexOf('}');
            if (lastBrace > firstBrace) {
                cleanText = cleanText.slice(firstBrace, lastBrace + 1);
            }
        } else if (firstBracket !== -1) {
            const lastBracket = cleanText.lastIndexOf(']');
            if (lastBracket > firstBracket) {
                cleanText = cleanText.slice(firstBracket, lastBracket + 1);
            }
        }
    }

    return cleanText;
}

/**
 * 安全解码 JSON 字符串字面量（准确还原 \uXXXX、\\n、\" 等所有标准转义）
 * @param {string} rawValue
 * @returns {string}
 */
function decodeJsonStringLiteral(rawValue) {
    try {
        return JSON.parse(`"${rawValue}"`);
    } catch (_) {
        return rawValue
            .replace(/\\"/g, '"')
            .replace(/\\n/g, '\n')
            .replace(/\\r/g, '\r')
            .replace(/\\t/g, '\t')
            .replace(/\\\\/g, '\\');
    }
}

// ==================== AI 概览增量解析器 ====================

/**
 * 解析流式 AI 概览 chunk
 * 使用单次遍历算法优化性能，避免嵌套循环
 * @param {string} chunk - 新增的文本块
 * @param {StreamingParserState} state - 解析器状态
 * @param {boolean} isDone - 是否已完成
 * @param {boolean} debugMode - 是否启用调试模式
 * @returns {{ completeObjects: object[], remainingBuffer: string, errors: string[] }}
 */
export function parseStreamingOverviewChunk(chunk, state, isDone = false, debugMode = false) {
    state.buffer += chunk;
    const completeObjects = [];
    const errors = [];

    stripThinkingFromStateBuffer(state, isDone);
    if (state.inThinkingBlock && !isDone) {
        return { completeObjects, remainingBuffer: state.buffer, errors };
    }

    // 预处理：仅在首次有非空有效内容时移除开头的 markdown 代码块标记
    if (!state.markdownCleaned && state.buffer.trim().length > 0) {
        const trimmed = state.buffer.trimStart();
        if (/^```json/i.test(trimmed)) {
            state.buffer = trimmed.replace(/^```json\s*/i, '').trimStart();
            state.hasMarkdownBlock = true;
            state.markdownCleaned = true;
        } else if (trimmed.startsWith('```') && trimmed.length >= 4) {
            state.buffer = trimmed.slice(3).trimStart();
            state.hasMarkdownBlock = true;
            state.markdownCleaned = true;
        } else if (!trimmed.startsWith('`')) {
            state.markdownCleaned = true;
        }
    }

    if (isDone && state.hasMarkdownBlock && state.buffer.trimEnd().endsWith('```')) {
        state.buffer = state.buffer.trimEnd().slice(0, -3).trimEnd();
    }

    let i = 0;
    let objectStart = -1;
    let depth = 0;
    let inString = false;
    let escapeNext = false;
    let lastObjectEnd = -1;

    while (i < state.buffer.length) {
        const char = state.buffer[i];

        if (escapeNext) {
            escapeNext = false;
            i++;
            continue;
        }

        if (char === '\\' && inString) {
            escapeNext = true;
            i++;
            continue;
        }

        if (char === '"') {
            inString = !inString;
            i++;
            continue;
        }

        if (!inString) {
            if (char === '{') {
                if (depth === 0) {
                    objectStart = i;
                }
                depth++;
            } else if (char === '}') {
                if (depth > 0) {
                    depth--;
                    if (depth === 0 && objectStart !== -1) {
                        const objectStr = state.buffer.slice(objectStart, i + 1);
                        try {
                            const obj = JSON.parse(objectStr);
                            if (obj.fileName !== undefined) {
                                completeObjects.push(obj);
                            }
                        } catch (e) {
                            const errorMsg = `解析失败：${objectStr.slice(0, 50)}...`;
                            errors.push(errorMsg);
                            if (debugMode) {
                                console.warn('[CharManager] [StreamingParser] 对象解析失败:', e.message);
                            }
                        }
                        lastObjectEnd = i;
                        objectStart = -1;
                    }
                } else if (debugMode) {
                    console.warn('[CharManager] [StreamingParser] 检测到噪声字符 }，已忽略');
                }
            }
        }

        i++;
    }

    if (lastObjectEnd !== -1) {
        state.buffer = state.buffer.slice(lastObjectEnd + 1);
    }

    if (isDone && state.buffer.trim()) {
        try {
            const fixed = state.buffer.trim();
            if (fixed.startsWith('{')) {
                let openBraces = 0;
                let inStr = false;
                let escape = false;

                for (let j = 0; j < fixed.length; j++) {
                    const c = fixed[j];
                    if (escape) { escape = false; continue; }
                    if (c === '\\' && inStr) { escape = true; continue; }
                    if (c === '"') { inStr = !inStr; continue; }
                    if (!inStr) {
                        if (c === '{') openBraces++;
                        else if (c === '}') openBraces--;
                    }
                }

                if (openBraces > 0) {
                    const repaired = fixed + '}'.repeat(openBraces);
                    const obj = JSON.parse(repaired);
                    if (obj.fileName !== undefined) {
                        completeObjects.push(obj);
                    }
                } else {
                    const obj = JSON.parse(fixed);
                    if (obj.fileName !== undefined) {
                        completeObjects.push(obj);
                    }
                }
            }
        } catch (e) {
            errors.push(`截断数据无法恢复：${state.buffer.slice(0, 50)}...`);
            if (debugMode) {
                console.warn('[CharManager] [StreamingParser] 截断数据修复失败:', e.message);
            }
        }
        state.buffer = '';
    }

    return { completeObjects, remainingBuffer: state.buffer, errors };
}

// ==================== 翻译增量解析器 ====================

/**
 * 解析流式翻译 chunk
 * @param {string} chunk - 新增的文本块
 * @param {StreamingParserState} state - 解析器状态
 * @param {string[]} expectedKeys - 期望的 key 列表
 * @param {boolean} isDone - 是否已完成
 * @param {boolean} debugMode - 是否启用调试模式
 * @returns {{ completePairs: object, incompleteKeys: string[], remainingBuffer: string, errors: string[] }}
 */
export function parseStreamingTranslationChunk(chunk, state, expectedKeys = null, isDone = false, debugMode = false) {
    state.buffer += chunk;
    const completePairs = {};
    const errors = [];

    stripThinkingFromStateBuffer(state, isDone);
    if (state.inThinkingBlock && !isDone) {
        return { completePairs, incompleteKeys: expectedKeys ? [...expectedKeys] : [], remainingBuffer: state.buffer, errors };
    }

    // 尝试完整解析
    try {
        const cleaned = cleanJsonText(state.buffer);
        if (cleaned) {
            const parsed = JSON.parse(cleaned);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                for (const [key, value] of Object.entries(parsed)) {
                    if (typeof value === 'string') {
                        completePairs[key] = value;
                    }
                }
                state.buffer = '';
                return { completePairs, incompleteKeys: [], remainingBuffer: '', errors: [] };
            }
        }
    } catch (e) {
        if (debugMode) {
            console.log('[CharManager] [StreamingParser] 完整 JSON 解析失败，切换到增量解析:', e.message);
        }
    }

    // 增量解析：查找已闭合的 "key": "value" 对（屏蔽未闭合思考段）
    const scanText = state.inThinkingBlock
        ? state.buffer.slice(0, state.buffer.search(/<(think|thought|reasoning)>/i))
        : state.buffer;

    const keyValueRegex = /"([^"\\]*(?:\\.[^"\\]*)*)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    let match;
    const matchedKeys = new Set();

    while ((match = keyValueRegex.exec(scanText)) !== null) {
        const rawKey = match[1];
        const rawValue = match[2];

        // 若 rawValue 以奇数个反斜杠结尾，说明闭合引号被转义，字符串未完成
        if (rawValue) {
            let backslashCount = 0;
            for (let i = rawValue.length - 1; i >= 0 && rawValue[i] === '\\'; i--) {
                backslashCount++;
            }
            if (backslashCount % 2 === 1) {
                continue;
            }
        }

        const key = decodeJsonStringLiteral(rawKey);
        const value = decodeJsonStringLiteral(rawValue);

        if (key && !completePairs[key] && !matchedKeys.has(key)) {
            completePairs[key] = value;
            matchedKeys.add(key);
        }
    }

    let incompleteKeys = [];
    if (expectedKeys) {
        incompleteKeys = expectedKeys.filter(k => completePairs[k] === undefined);
    }

    if (isDone) {
        if (state.buffer.trim()) {
            errors.push(`翻译数据截断，已恢复 ${Object.keys(completePairs).length} 个字段`);
        }
        state.buffer = '';
    }

    return { completePairs, incompleteKeys, remainingBuffer: state.buffer, errors };
}
