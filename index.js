// Context Kit — TauriTavern / SillyTavern 第三方扩展
//  1. 上下文用量统计（输入框上方的进度条 + 详情面板 + /ctx）
//  2. 手动 / 自动压缩上下文（旧消息 → 摘要 + 隐藏，可撤销，/compact）
//  3. 防误滑：屏蔽"在消息上横向滑动触发重新生成"，箭头点击不受影响
//  4. 回复定位：AI 回复完自动回到这条回复的开头（或输出时就停在开头）
//  5. 提示词缓存命中率（读 TauriTavern 写在每条回复上的 extra.prompt_cache）

import { COLORS, fmt, fmtRate, rateOf, computeCacheStats, renderDetails, thresholdOf, parseThreshold } from './ui.js';

// 内部模块用容错的动态导入：即使某个版本改了导出名，插件其余功能（如防误滑）照常工作。
let scriptMod = {};
let tokenizerMod = {};
try { scriptMod = await import('../../../../script.js'); } catch (e) { console.warn('[ContextKit] script.js import failed', e); }
try { tokenizerMod = await import('../../../tokenizers.js'); } catch (e) { console.warn('[ContextKit] tokenizers.js import failed', e); }

const MODULE = 'ctxkit';
const PROMPT_KEY = 'ctxkit_summary';
const TAG = 'ctxkit_compact';
const LOG = '[ContextKit]';

const DEFAULT_SYSTEM_PROMPT = '你是一个严谨的剧情记录员，负责把长篇角色扮演对话压缩成准确、信息密集的摘要。你只输出摘要本身。';

const DEFAULT_PROMPT = `请把下面这段角色扮演对话压缩成一份"前情摘要"。它将替代这些原始消息，成为后续对话关于这段剧情的唯一记忆。

要求：
- 按时间顺序记录关键剧情事件和转折。
- 必须保留：出场人物及其关系变化、重要承诺/约定/秘密、获得或失去的物品与能力、当前所处的时间地点与人物状态、尚未解决的伏笔和目标。
- 保留对后续剧情有影响的具体细节（名字、称呼、数字、设定），删除寒暄、重复描写和无关细节。
- 如果已有旧摘要，把旧摘要和新对话合并成一份完整的新摘要，不要丢掉旧摘要里仍然重要的信息。
- 使用与对话相同的语言，用客观的第三人称叙述。
- 控制在约 {{words}} 字以内。只输出摘要正文，不要前言、解释或额外说明。

【已有摘要】
{{existing}}

【需要压缩的新对话】
{{transcript}}`;

const DEFAULT_TEMPLATE = '[此前剧情摘要（更早的消息已被压缩）]\n{{summary}}';

const defaults = {
    showBar: true,
    showCache: true,
    refreshOnOpen: true,
    swipeGuard: 'generate', // off | generate | all
    swipeToast: true,
    jumpToHead: 'end', // off | end（输出完跳到开头） | pin（输出时停在开头）
    keepMessages: 10,
    summaryWords: 1000,
    summaryResponseLength: 2000,
    summaryTimeout: 300, // 单次总结请求最多等多少秒，0 = 不限
    chunkTokens: 60000, // 单次总结请求最多送入多少 token 的对话，0 = 按上下文上限
    reviewSummary: true,
    stripHtml: true,
    autoMode: 'notify', // off | notify | auto
    autoPercent: 85,
    autoTokens: 0, // > 0 时按固定 token 数触发，忽略 autoPercent
    injectPosition: 0, // 0 = 系统提示区(IN_PROMPT) 1 = 聊天记录内(IN_CHAT) 2 = 最前(BEFORE_PROMPT)
    injectDepth: 4,
    injectRole: 0, // 0 system 1 user 2 assistant
    injectTemplate: DEFAULT_TEMPLATE,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    prompt: DEFAULT_PROMPT,
};

// ---------- 运行时状态 ----------
let lastUsage = null;
let armed = null;            // 最近一次 GENERATION_STARTED 的 { type, dryRun }
let realGenerating = false;  // 正在进行真实（非 dry-run、非 quiet）生成
let compacting = false;
let compactRun = null;       // 正在进行的压缩：{ cancel(reason) }
let notifiedForChat = null;
let refreshTimer = null;
let lastSwipeToast = 0;
let pendingMeasure = null;

// ---------- 工具函数 ----------
const ctx = () => SillyTavern.getContext();

function settings() {
    const es = ctx().extensionSettings;
    es[MODULE] ??= {};
    for (const [k, v] of Object.entries(defaults)) {
        if (es[MODULE][k] === undefined) es[MODULE][k] = v;
    }
    return es[MODULE];
}

function getMeta(create = false) {
    const md = ctx().chatMetadata;
    if (!md) return null;
    if (!md[MODULE] && create) md[MODULE] = { summary: '', history: [] };
    const m = md[MODULE];
    if (m && !Array.isArray(m.history)) m.history = [];
    return m ?? null;
}

function hasChat() {
    const c = ctx();
    return Boolean(c.getCurrentChatId?.()) && Array.isArray(c.chat);
}

function safeCall(fn, fallback) {
    try {
        const v = Number(fn());
        return Number.isFinite(v) && v > 0 ? v : fallback;
    } catch {
        return fallback;
    }
}

function clampInt(v, min, max, fallback) {
    const n = parseInt(v, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function contentToText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map(p => (typeof p === 'string' ? p : (p?.type === 'text' ? p.text : ''))).filter(Boolean).join('\n');
    }
    return '';
}

function stripReasoning(text) {
    return String(text ?? '')
        .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
        .trim();
}

function setMessageHiddenDom(index, hidden) {
    $(`#chat .mes[mesid="${index}"]`).attr('is_system', String(hidden));
}

function isBusy() {
    const stop = document.getElementById('mes_stop');
    return Boolean(stop) && getComputedStyle(stop).display !== 'none';
}

function refreshSwipes() {
    const c = ctx();
    try {
        if (typeof c.swipe?.refresh === 'function') c.swipe.refresh();
        else if (typeof c.refreshSwipeButtons === 'function') c.refreshSwipeButtons();
    } catch (e) {
        console.debug(LOG, 'refresh swipes failed', e);
    }
}

// ---------- 1. 上下文统计 ----------

function getMaxCtx() {
    if (typeof scriptMod.getMaxContextTokens === 'function') return safeCall(scriptMod.getMaxContextTokens, 0);
    const c = ctx();
    return Number(c.mainApi === 'openai' ? c.chatCompletionSettings?.openai_max_context : c.maxContext) || 0;
}

function getMaxResp() {
    if (typeof scriptMod.getMaxResponseTokens === 'function') return safeCall(scriptMod.getMaxResponseTokens, 0);
    const c = ctx();
    return Number(c.mainApi === 'openai' ? c.chatCompletionSettings?.openai_max_tokens : 0) || 0;
}

function getLimits() {
    const max = getMaxCtx();
    const reserve = getMaxResp();
    return { max, reserve, budget: Math.max(1, max - reserve) };
}

/**
 * 统计一次真实/预演生成的最终提示词。
 * 注意：在第一个 await 之前把数据拷贝出来，避免之后被其他代码修改。
 */
async function measure(data, dryRun) {
    const c = ctx();
    const isChat = Array.isArray(data?.prompt);
    const messages = isChat
        ? data.prompt.map(m => ({ role: m?.role, content: contentToText(m?.content), ...(m?.name ? { name: m.name } : {}) }))
        : null;
    const text = !isChat ? (typeof data?.prompt === 'string' ? data.prompt : (typeof data?.input === 'string' ? data.input : '')) : '';
    const summaryText = c.extensionPrompts?.[PROMPT_KEY]?.value || '';
    const chatId = c.getCurrentChatId?.();
    // 检查摘要是否真的进了提示词（预设关闭 Main Prompt 时，对话补全下的系统区注入会被丢掉）
    const probe = String(getMeta()?.summary || '').trim().slice(0, 40);
    const summaryFound = !probe || (isChat ? messages.some(m => m.content.includes(probe)) : text.includes(probe));

    let used = 0, system = 0, conversation = 0;
    if (isChat) {
        let counts = null;
        if (typeof tokenizerMod.countOpenAIMessageTokensBatchAsync === 'function') {
            try { counts = await tokenizerMod.countOpenAIMessageTokensBatchAsync(messages); } catch { counts = null; }
        }
        if (!Array.isArray(counts)) {
            counts = await Promise.all(messages.map(m => c.getTokenCountAsync(m.content)));
        }
        messages.forEach((m, i) => {
            const n = Number(counts?.[i]) || 0;
            if (m.role === 'system') system += n; else conversation += n;
        });
        used = system + conversation + 3;
    } else {
        if (!text) return;
        used = await c.getTokenCountAsync(text);
    }
    const summary = summaryText ? await c.getTokenCountAsync(summaryText) : 0;

    if (ctx().getCurrentChatId?.() !== chatId) return;
    lastUsage = { ...getLimits(), used, system, conversation, summary, summaryFound, isChat, dryRun, at: Date.now(), estimated: false };
    renderBar();
}

function scheduleRefresh(delay = 800) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { refreshUsage(); }, delay);
}

/** 预演一次生成（dry-run，不发请求），得到"下一次请求会发送的内容"的准确统计。 */
async function refreshUsage() {
    if (!hasChat() || compacting || isBusy()) return;
    try {
        pendingMeasure = null;
        await ctx().generate('normal', {}, true);
        // dry-run 在发出 GENERATE_AFTER_DATA 后立刻返回，统计还在异步进行，等它算完。
        if (pendingMeasure) await pendingMeasure;
    } catch (e) {
        console.warn(LOG, 'dry-run failed', e);
    }
}

function getTruncatedCount() {
    const c = ctx();
    const id = c.chatMetadata?.lastInContextMessageId;
    if (!Number.isInteger(id) || id <= 0 || !Array.isArray(c.chat)) return 0;
    let n = 0;
    for (let i = 0; i < Math.min(id, c.chat.length); i++) {
        if (c.chat[i] && !c.chat[i].is_system) n++;
    }
    return n;
}

function getChatStats() {
    const chat = ctx().chat || [];
    let compacted = 0, hidden = 0;
    for (const m of chat) {
        if (!m?.is_system) continue;
        if (m.extra?.[TAG]) compacted++; else hidden++;
    }
    return { total: chat.length, compacted, hidden };
}

function levelOf(used, budget) {
    const threshold = thresholdOf(budget, settings());
    if (used >= threshold) return 'danger';
    if (used >= threshold * 0.75) return 'warn';
    return 'ok';
}

function describeThreshold(s = settings()) {
    return Number(s.autoTokens) > 0 ? fmt(s.autoTokens) : `${s.autoPercent}%`;
}

function ensureBar() {
    let bar = document.getElementById('ctxkit_bar');
    if (bar) return bar;
    const sheld = document.getElementById('form_sheld');
    if (!sheld) return null;
    bar = document.createElement('div');
    bar.id = 'ctxkit_bar';
    bar.title = '点击查看上下文详情 / 压缩';
    bar.innerHTML = '<span class="ctxkit_label"></span><div class="ctxkit_meter ctxkit_meter_mini"></div><span class="ctxkit_frac"></span><span class="ctxkit_cache"></span>';
    bar.addEventListener('click', () => showDetails());
    sheld.prepend(bar);
    return bar;
}

function renderBar() {
    const s = settings();
    const existing = document.getElementById('ctxkit_bar');
    if (!s.showBar || !hasChat()) {
        existing?.classList.add('ctxkit_hidden');
        return;
    }
    const bar = ensureBar();
    if (!bar) return;
    bar.classList.remove('ctxkit_hidden');
    const label = bar.querySelector('.ctxkit_label');
    const meter = bar.querySelector('.ctxkit_meter');
    const frac = bar.querySelector('.ctxkit_frac');
    renderCacheTag(bar.querySelector('.ctxkit_cache'), s);
    const compressed = Boolean(getMeta()?.summary);
    const tag = compressed ? (lastUsage?.summaryFound === false ? ' · ⚠摘要未注入' : ' · 已压缩') : '';

    if (!lastUsage) {
        meter.innerHTML = '';
        bar.dataset.level = 'ok';
        label.textContent = '上下文';
        frac.textContent = `统计中…${tag}`;
        return;
    }
    const u = lastUsage;
    const total = Math.max(1, u.max);
    const summary = Math.min(u.summary || 0, u.used);
    const parts = u.isChat
        ? [[COLORS.chat, u.conversation], [COLORS.system, Math.max(0, u.system - summary)], [COLORS.summary, summary]]
        : [[COLORS.chat, Math.max(0, u.used - summary)], [COLORS.summary, summary]];
    parts.push([COLORS.reserve, u.reserve, 'ctxkit_m_res']);
    meter.innerHTML = parts.filter(([, v]) => v > 0)
        .map(([c, v, cls]) => `<i class="${cls || ''}" style="--c:${c};flex-basis:${(v / total * 100).toFixed(3)}%"></i>`).join('');
    bar.dataset.level = levelOf(u.used, u.budget);
    label.textContent = `${Math.round(u.used / total * 100)}%${u.estimated ? '≈' : ''}`;
    frac.textContent = `${fmt(u.used)} / ${fmt(total)}${tag}`;
}

/** 用量条上的"缓存 xx%"：只看最新一条回复，没有数据就不显示。和 lastUsage 无关，切换聊天时也会立刻更新。 */
function renderCacheTag(el, s) {
    if (!el) return;
    const last = s.showCache ? computeCacheStats(ctx().chat)?.last : null;
    if (!last) {
        el.textContent = '';
        el.removeAttribute('title');
        return;
    }
    el.textContent = `· 缓存 ${fmtRate(rateOf(last))}`;
    el.title = `上次请求的提示词缓存命中：${fmt(last.cached)} / ${fmt(last.input)} token`;
}

function detailsModel(settingsOpen = false) {
    const s = settings();
    const meta = getMeta();
    return {
        usage: lastUsage,
        limits: getLimits(),
        autoMode: s.autoMode,
        autoPercent: Number(s.autoPercent),
        autoTokens: Number(s.autoTokens) || 0,
        settings: s,
        settingsOpen,
        stats: getChatStats(),
        truncated: getTruncatedCount(),
        summary: meta?.summary ? { text: meta.summary, count: meta.history.length } : null,
        summaryMissing: Boolean(lastUsage && meta?.summary && lastUsage.summaryFound === false),
        cache: computeCacheStats(ctx().chat),
    };
}

async function showDetails() {
    const c = ctx();
    if (!hasChat()) {
        toastr.info('请先打开一个聊天');
        return;
    }
    const $root = $('<div class="ctxkit_popup"></div>').html(renderDetails(detailsModel()));
    const popup = new c.Popup($root, c.POPUP_TYPE.DISPLAY, '', { allowVerticalScrolling: true });
    const rerender = () => {
        const open = $root.find('.ctxkit_settings_fold').prop('open');
        $root.html(renderDetails(detailsModel(Boolean(open))));
    };

    $root.on('change', '[data-set]', async function () {
        const key = this.dataset.set;
        const st = settings();
        if (key === 'threshold') {
            let next = null;
            if (this.value === 'custom') {
                const input = await ctx().callGenericPopup(
                    '<h3>自定义压缩阈值</h3><p>填百分比（占可用预算）或固定 token 数，例如 <code>75%</code>、<code>60000</code>、<code>60K</code>。</p>',
                    ctx().POPUP_TYPE.INPUT, describeThreshold(st), { okButton: '确定', cancelButton: '取消' });
                if (typeof input === 'string') {
                    next = parseThreshold(input);
                    if (!next) toastr.warning('没看懂这个阈值，请填 10%~100% 或至少 1000 的 token 数');
                }
            } else if (this.value.startsWith('p')) {
                next = { autoPercent: Number(this.value.slice(1)), autoTokens: 0 };
            } else if (this.value.startsWith('t')) {
                next = { autoTokens: Number(this.value.slice(1)) };
            }
            if (next) Object.assign(st, next);
        } else if (this.type === 'checkbox') {
            st[key] = this.checked;
        } else if (this.type === 'number') {
            const n = Number(this.value);
            if (!Number.isFinite(n) || n < 0) { rerender(); return; }
            st[key] = n;
        } else {
            st[key] = this.value;
        }
        ctx().saveSettingsDebounced();
        syncDrawer();
        notifiedForChat = null;
        rerender();
        renderBar();
    });
    $root.on('click', '[data-act]', async function () {
        const act = this.dataset.act;
        if (act === 'refresh') {
            $(this).text('刷新中…');
            await refreshUsage();
            rerender();
            return;
        }
        await popup.completeCancelled();
        if (act === 'compact') compact();
        else if (act === 'edit') editSummary();
        else if (act === 'undo') undoLast();
    });
    await popup.show();
}

// ---------- 2. 压缩 ----------

function formatMessage(m) {
    if (!m) return '';
    const s = settings();
    let text = stripReasoning(m.mes);
    if (s.stripHtml) {
        text = text
            .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, '')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<[^>]+>/g, '');
    }
    text = text.replace(/\n{3,}/g, '\n\n').trim();
    if (!text) return '';
    const name = m.name || (m.is_user ? 'User' : 'Assistant');
    return `${name}: ${text}`;
}

/** 只用来分段，近似即可：对话补全走一次批量统计，否则分批并发，都失败就按字数估算。 */
async function countLines(lines, onProgress) {
    const c = ctx();
    const estimate = line => Math.ceil(line.length * 1.2);
    if (c.mainApi === 'openai' && typeof tokenizerMod.countOpenAIMessageTokensBatchAsync === 'function') {
        try {
            onProgress?.(0, lines.length);
            const counts = await tokenizerMod.countOpenAIMessageTokensBatchAsync(lines.map(content => ({ role: 'user', content })));
            if (Array.isArray(counts) && counts.length === lines.length) return counts.map((n, k) => Number(n) || estimate(lines[k]));
        } catch (e) {
            console.warn(LOG, 'batch token count failed, falling back', e);
        }
    }
    const counts = new Array(lines.length);
    const STEP = 32;
    for (let k = 0; k < lines.length; k += STEP) {
        onProgress?.(k, lines.length);
        const part = lines.slice(k, k + STEP);
        const res = await Promise.all(part.map(line => c.getTokenCountAsync(line).catch(() => estimate(line))));
        res.forEach((n, j) => { counts[k + j] = Number(n) || estimate(part[j]); });
    }
    return counts;
}

async function buildChunks(indices, prevSummary, onProgress) {
    const c = ctx();
    const s = settings();
    const maxCtx = getMaxCtx() || 8192;
    const respLen = Number(s.summaryResponseLength) > 0 ? Number(s.summaryResponseLength) : (getMaxResp() || 1024);
    const overhead = (await c.getTokenCountAsync(String(s.prompt) + String(s.systemPrompt))) + 200;
    const prevTok = prevSummary ? await c.getTokenCountAsync(prevSummary) : 0;
    const summaryReserve = Math.max(prevTok, Math.round(Number(s.summaryWords || 1000) * 1.5));
    let budget = Math.max(1000, Math.floor((maxCtx - respLen - overhead - summaryReserve) * 0.9));
    // 上下文很大的模型会把全部旧消息塞进一次请求，非流式请求可能要等很久甚至被中转断开，所以单次封顶。
    if (Number(s.chunkTokens) > 0) budget = Math.min(budget, Math.max(1000, Number(s.chunkTokens)));

    const lines = indices.map(i => formatMessage(c.chat[i])).filter(Boolean);
    const counts = await countLines(lines, onProgress);

    const chunks = [];
    let cur = [];
    let curTok = 0;
    for (let k = 0; k < lines.length; k++) {
        const line = lines[k];
        const t = counts[k];
        if (cur.length && curTok + t > budget) {
            chunks.push(cur.join('\n\n'));
            cur = [];
            curTok = 0;
        }
        cur.push(line);
        curTok += t;
    }
    if (cur.length) chunks.push(cur.join('\n\n'));
    return chunks;
}

async function summarizeOnce(prevSummary, transcript) {
    const c = ctx();
    const s = settings();
    const prompt = String(s.prompt || DEFAULT_PROMPT)
        .replace(/\{\{words\}\}/g, () => String(s.summaryWords))
        .replace(/\{\{existing\}\}/g, () => prevSummary || '（无）')
        .replace(/\{\{transcript\}\}/g, () => transcript);
    const res = await c.generateRaw({
        prompt,
        systemPrompt: String(s.systemPrompt || ''),
        responseLength: Number(s.summaryResponseLength) > 0 ? Number(s.summaryResponseLength) : null,
    });
    return stripReasoning(res);
}

function applyInjection() {
    const c = ctx();
    const s = settings();
    const m = hasChat() ? getMeta() : null;
    const summary = String(m?.summary || '').trim();
    const value = summary ? String(s.injectTemplate || DEFAULT_TEMPLATE).replace(/\{\{summary\}\}/g, () => summary) : '';
    c.setExtensionPrompt(PROMPT_KEY, value, Number(s.injectPosition), Number(s.injectDepth), false, Number(s.injectRole));
}

function fmtElapsed(ms) {
    const sec = Math.max(0, Math.round(ms / 1000));
    const m = Math.floor(sec / 60);
    return m ? `${m} 分 ${String(sec % 60).padStart(2, '0')} 秒` : `${sec} 秒`;
}

/** generateRaw 会监听 GENERATION_STOPPED 并中止自己的请求（和点"停止"按钮一样）。 */
function abortGenerateRaw() {
    try {
        const c = ctx();
        const et = c.eventTypes ?? c.event_types;
        Promise.resolve(c.eventSource.emit(et.GENERATION_STOPPED)).catch(() => { });
    } catch (e) {
        console.warn(LOG, 'abort failed', e);
    }
}

/**
 * 一次压缩的进度提示 + 取消 / 超时。
 * 取消时既发中止事件断开请求，也直接让正在等的那一步失败——即使请求不理会中止，压缩也一定能退出。
 */
function startCompactRun() {
    let toast = null;
    let text = '';
    let since = Date.now();
    let showTimer = false;
    let current = null; // 正在等的那一步的 reject
    const tick = setInterval(() => { if (showTimer) render(); }, 1000);

    function render() {
        if (run.ended) return;
        if (!toast || !document.body.contains(toast[0])) {
            // 消息不能为空，否则 toastr 不会生成 .toast-message
            toast = toastr.info(text || '…', 'Context Kit', {
                timeOut: 0, extendedTimeOut: 0, tapToDismiss: false,
                onclick: () => run.cancel(),
            });
        }
        const msg = toast?.find('.toast-message');
        if (!msg?.length) return;
        const line = document.createElement('div');
        line.textContent = showTimer ? `${text} 已等待 ${fmtElapsed(Date.now() - since)}` : text;
        const hint = document.createElement('small');
        hint.textContent = run.cancelReason ? '' : '点这里取消';
        msg.empty().append(line, hint);
    }

    const run = {
        ended: false,
        cancelReason: null,
        cancelledByUser: false,
        stage(msg, { timer = false } = {}) {
            text = msg;
            showTimer = timer;
            since = Date.now();
            render();
        },
        /** 等一个 promise；取消或超时会让它立刻失败。 */
        wait(promise, timeout = null) {
            if (run.cancelReason) return Promise.reject(new Error(run.cancelReason));
            return new Promise((resolve, reject) => {
                let settled = false;
                let to = null;
                const finish = (fn, v) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(to);
                    if (current === fail) current = null;
                    fn(v);
                };
                const fail = err => finish(reject, err);
                current = fail;
                if (timeout) to = setTimeout(() => run.cancel(timeout.reason, false), timeout.ms);
                Promise.resolve(promise).then(v => finish(resolve, v), fail);
            });
        },
        cancel(reason = '已取消压缩', byUser = true) {
            if (run.ended || run.cancelReason) return;
            run.cancelReason = reason;
            run.cancelledByUser = byUser;
            text = '正在取消…';
            showTimer = false;
            render();
            abortGenerateRaw();
            current?.(new Error(reason));
        },
        end() {
            if (run.ended) return;
            run.ended = true;
            clearInterval(tick);
            if (toast) toastr.clear(toast);
            if (compactRun === run) compactRun = null;
        },
    };
    compactRun = run;
    return run;
}

/**
 * 压缩：把"最近 keep 条以外"的可见消息总结成摘要，然后隐藏它们（不删除）。
 * 被隐藏的消息不再发送给模型，摘要通过扩展提示词注入。
 */
async function compact({ keep, auto = false } = {}) {
    const c = ctx();
    const s = settings();
    if (compacting) {
        return toastr.info('正在压缩中…卡住了的话点这里取消', 'Context Kit', { onclick: () => compactRun?.cancel() });
    }
    if (!hasChat()) return toastr.info('请先打开一个聊天');
    if (isBusy()) return toastr.warning('正在生成回复，请等生成结束后再压缩');

    keep = clampInt(keep ?? s.keepMessages, 0, 100000, 10);
    const chatId = c.getCurrentChatId();
    const chat = c.chat;
    const lenAtStart = chat.length;
    const end = lenAtStart - keep;
    const targets = [];
    for (let i = 0; i < end; i++) {
        if (chat[i] && !chat[i].is_system) targets.push(i);
    }
    if (!targets.length) {
        return toastr.info(`没有需要压缩的消息（最近 ${keep} 条保留原文）`);
    }

    if (!auto) {
        const ok = await c.callGenericPopup(
            `<h3>压缩上下文</h3><p>将把 <b>#${targets[0]} ~ #${targets.at(-1)}</b> 中的 <b>${targets.length}</b> 条消息总结成摘要，然后<b>隐藏</b>这些消息（不会删除，可以随时撤销）。</p><p>最近 <b>${keep}</b> 条消息保留原文。会调用一次当前 API 生成摘要。</p>`,
            c.POPUP_TYPE.CONFIRM, '', { okButton: '开始压缩', cancelButton: '取消' });
        if (!ok) return;
    }

    compacting = true;
    c.deactivateSendButtons?.();
    const run = startCompactRun();
    try {
        const meta = getMeta();
        const prev = String(meta?.summary || '');
        run.stage('正在整理要压缩的消息…');
        const chunks = await run.wait(buildChunks(targets, prev, (done, total) => run.stage(`正在统计消息长度（${done}/${total}）…`)));
        let summary = prev;
        const limit = Math.max(0, Number(s.summaryTimeout) || 0);
        for (let k = 0; k < chunks.length; k++) {
            run.stage(chunks.length > 1 ? `正在生成摘要（${k + 1}/${chunks.length}）…` : '正在生成摘要…', { timer: true });
            const next = await run.wait(summarizeOnce(summary, chunks[k]), limit
                ? { ms: limit * 1000, reason: `等了 ${fmtElapsed(limit * 1000)} 还没有返回，已取消。可能是 API / 中转卡住了，或者一次送入的内容太多；可以在设置里调小"单次最多送入"或调大"单次请求超时"。` }
                : null);
            if (ctx().getCurrentChatId() !== chatId) throw new Error('聊天已切换，压缩已取消');
            if (!next) throw new Error('模型返回了空摘要（可能被拒绝或回复长度太短）');
            summary = next;
        }
        run.end();

        // 自动模式不经人工确认：过短的输出多半是拒答或报错，不应用。
        if (auto && summary.length < Math.min(60, Number(s.summaryWords) / 4)) {
            throw new Error(`自动压缩得到的摘要过短（${summary.length} 字），疑似失败，未应用：${summary.slice(0, 60)}`);
        }

        if (s.reviewSummary && !auto) {
            const edited = await c.callGenericPopup(
                '<h3>确认摘要</h3><p>可以直接修改。点"应用压缩"后旧消息会被隐藏，摘要会替代它们发给模型。</p>',
                c.POPUP_TYPE.INPUT, summary, { rows: 16, wide: true, large: true, okButton: '应用压缩', cancelButton: '放弃' });
            if (typeof edited !== 'string' || !edited.trim()) {
                toastr.info('已放弃，本次没有任何改动');
                return;
            }
            summary = edited.trim();
        }

        const live = ctx();
        if (live.getCurrentChatId() !== chatId) throw new Error('聊天已切换，压缩已取消');
        if (live.chat.length < lenAtStart) throw new Error('压缩期间消息被删除，为安全起见已取消');

        const id = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
        const hidden = [];
        for (const i of targets) {
            const msg = live.chat[i];
            if (!msg || msg.is_system) continue;
            msg.is_system = true;
            msg.extra ??= {};
            msg.extra[TAG] = id;
            hidden.push(i);
            setMessageHiddenDom(i, true);
        }
        const m = getMeta(true);
        m.history.push({ id, at: Date.now(), count: hidden.length, from: hidden[0], to: hidden.at(-1), prevSummary: prev });
        if (m.history.length > 20) m.history.splice(0, m.history.length - 20);
        m.summary = summary;
        applyInjection();
        refreshSwipes();
        await live.saveChat();
        notifiedForChat = null;
        lastUsage = null;
        renderBar();
        toastr.success(`已压缩 ${hidden.length} 条消息为摘要（可在上下文面板撤销）`, 'Context Kit');
        scheduleRefresh(300);
    } catch (e) {
        console.error(LOG, e);
        if (run.cancelledByUser) toastr.info('已取消压缩，本次没有任何改动', 'Context Kit');
        else toastr.error(String(e?.message || e), '压缩失败', { timeOut: 15000 });
    } finally {
        run.end();
        compacting = false;
        c.activateSendButtons?.();
    }
}

async function undoLast() {
    const c = ctx();
    if (!hasChat()) return toastr.info('请先打开一个聊天');
    const meta = getMeta();
    const h = meta?.history?.at(-1);
    if (!h) return toastr.info('当前聊天没有可撤销的压缩');
    const ok = await c.callGenericPopup(
        `<h3>撤销上次压缩</h3><p>将恢复 ${h.count} 条被隐藏的消息，并把摘要回退到压缩之前的版本。</p>`,
        c.POPUP_TYPE.CONFIRM, '', { okButton: '撤销', cancelButton: '取消' });
    if (!ok) return;

    let n = 0;
    c.chat.forEach((msg, i) => {
        if (msg?.extra?.[TAG] === h.id) {
            msg.is_system = false;
            delete msg.extra[TAG];
            setMessageHiddenDom(i, false);
            n++;
        }
    });
    meta.summary = h.prevSummary || '';
    meta.history.pop();
    applyInjection();
    refreshSwipes();
    await c.saveChat();
    lastUsage = null;
    renderBar();
    toastr.success(`已恢复 ${n} 条消息`, 'Context Kit');
    scheduleRefresh(300);
}

async function editSummary() {
    const c = ctx();
    if (!hasChat()) return toastr.info('请先打开一个聊天');
    const meta = getMeta();
    const value = await c.callGenericPopup(
        '<h3>编辑压缩摘要</h3><p>这段文字会作为"前情摘要"发给模型。清空则不再注入（已隐藏的消息不会自动恢复，需要的话用"撤销"）。</p>',
        c.POPUP_TYPE.INPUT, meta?.summary || '', { rows: 16, wide: true, large: true, okButton: '保存', cancelButton: '取消' });
    if (typeof value !== 'string') return;
    getMeta(true).summary = value.trim();
    applyInjection();
    await c.saveMetadata();
    renderBar();
    toastr.success('摘要已保存', 'Context Kit');
    scheduleRefresh(300);
}

async function onGenerationEnded() {
    renderBar(); // 新回复带来了新的缓存数据
    if (!realGenerating) return;
    realGenerating = false;
    if (!hasChat()) return;

    // 把刚生成的回复粗略计入用量（下一次请求会包含它）
    const c = ctx();
    const last = c.chat.at(-1);
    if (lastUsage && last && !last.is_user && !last.is_system) {
        try {
            const extra = await c.getTokenCountAsync(String(last.mes || ''));
            lastUsage = { ...lastUsage, used: lastUsage.used + extra, conversation: lastUsage.conversation + extra, estimated: true };
            renderBar();
        } catch { /* ignore */ }
    }

    const s = settings();
    if (s.autoMode === 'off' || !lastUsage || compacting) return;
    const pct = Math.round(lastUsage.used / lastUsage.budget * 100);
    if (lastUsage.used < thresholdOf(lastUsage.budget, s)) return;
    const chatId = c.getCurrentChatId();

    if (s.autoMode === 'auto') {
        toastr.info(`上下文已用 ${fmt(lastUsage.used)}（${pct}%），超过阈值 ${describeThreshold(s)}，自动压缩中…`, 'Context Kit');
        setTimeout(() => compact({ auto: true }), 500);
    } else if (notifiedForChat !== chatId) {
        notifiedForChat = chatId;
        toastr.warning(`上下文已用 ${fmt(lastUsage.used)}（${pct}%），超过阈值 ${describeThreshold(s)}。点这里压缩。`, 'Context Kit', {
            timeOut: 12000,
            onclick: () => compact(),
        });
    }
}

// ---------- 3. 防误滑 ----------

function lastMessageWouldGenerate() {
    const chat = ctx().chat;
    const m = Array.isArray(chat) ? chat[chat.length - 1] : null;
    if (!m || m.is_user || m.is_system) return false;
    const count = Array.isArray(m.swipes) ? m.swipes.length : 1;
    const id = Number.isInteger(m.swipe_id) ? m.swipe_id : 0;
    return id >= count - 1;
}

function installSwipeGuard() {
    // 内置手势监听挂在 document 的冒泡阶段，这里用 window 捕获阶段先一步拦下。
    const handler = (e) => {
        const mode = settings().swipeGuard;
        if (mode === 'off') return;
        if (!(e.target instanceof Element) || !e.target.closest('#sheld')) return;
        // swiped-left = 手指向左划 = 触发"右箭头"（下一个回复 / 生成新回复）
        const block = mode === 'all' || (e.type === 'swiped-left' && lastMessageWouldGenerate());
        if (!block) return;
        e.stopImmediatePropagation();
        e.stopPropagation();
        if (settings().swipeToast && mode !== 'all' && Date.now() - lastSwipeToast > 4000) {
            lastSwipeToast = Date.now();
            toastr.info('已拦截滑动重新生成。需要新回复请点右箭头。', '', { timeOut: 2000 });
        }
    };
    window.addEventListener('swiped-left', handler, true);
    window.addEventListener('swiped-right', handler, true);
}

// ---------- 4. 回复定位到开头 ----------
// 原版在流式输出时一直把聊天拉到最底部，长回复读完还得手动往上翻到第一行。
//  end：输出完成后，如果还停在底部，就跳回本轮第一条回复的开头。
//  pin：输出过程中，回复开头一到屏幕顶就停住，后面的内容在下方继续生成。
// 用户在本轮里自己动过滚动（滚轮/触摸/拖滚动条/翻页键），就不再干预。

const HEAD_GAP = 6;
const HEAD_HOLD_MS = 1500;
const NO_HEAD_TYPES = new Set(['quiet', 'impersonate', 'continue']);
const NAV_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ']);

let headRound = null; // { startLen, anchor, group, released }
let headHold = null;  // { anchor, until, released } 跳转后短暂挡住其他"滚到底部"
let headTimer = null;

const chatEl = () => document.getElementById('chat');

function headAnchor(round) {
    const chat = ctx().chat;
    if (!Array.isArray(chat)) return null;
    const ok = i => chat[i] && !chat[i].is_user && !chat[i].is_system;
    if (round.anchor != null) return ok(round.anchor) ? round.anchor : null;
    for (let i = round.startLen; i < chat.length; i++) {
        if (ok(i)) return (round.anchor = i);
    }
    return null;
}

/** 把第 index 条消息的开头放到聊天区顶部；开头本来就在屏幕内时不动。 */
function scrollToHead(index) {
    const chat = chatEl();
    const mes = chat?.querySelector(`.mes[mesid="${index}"]`);
    if (!mes) return false;
    const delta = mes.getBoundingClientRect().top - chat.getBoundingClientRect().top - HEAD_GAP;
    if (delta >= -1) return false;
    chat.scrollTop += delta;
    return true;
}

function nearBottom() {
    const chat = chatEl();
    return Boolean(chat) && chat.scrollHeight - chat.clientHeight - chat.scrollTop < 80;
}

function beginHeadRound(type, { group = false } = {}) {
    clearTimeout(headTimer);
    headHold = null;
    // 群聊里每个角色都会触发一次 GENERATION_STARTED，整轮只认第一条回复。
    if (!group && headRound?.group) return;
    if (settings().jumpToHead === 'off' || NO_HEAD_TYPES.has(type) || !hasChat()) {
        headRound = null;
        return;
    }
    const chat = ctx().chat;
    const last = chat.length - 1;
    // swipe / regenerate 是在原来那条回复上重新生成
    const reuse = (type === 'swipe' || type === 'regenerate') && chat[last] && !chat[last].is_user;
    headRound = { startLen: chat.length, anchor: reuse ? last : null, group, released: false };
}

function finishHeadRound() {
    const round = headRound;
    headRound = null;
    const mode = settings().jumpToHead;
    if (!round || mode === 'off') return;
    const chatId = ctx().getCurrentChatId?.();
    clearTimeout(headTimer);
    // 原版最后一次"滚到底部"排在下一帧，等它执行完再跳
    headTimer = setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => {
        if (headRound || ctx().getCurrentChatId?.() !== chatId) return;
        const anchor = headAnchor(round);
        if (anchor == null) return;
        if (mode === 'pin' ? round.released : !nearBottom()) return;
        scrollToHead(anchor);
        headHold = { anchor, until: Date.now() + HEAD_HOLD_MS, released: false };
    })), 30);
}

function releaseHead() {
    if (headRound) headRound.released = true;
    if (headHold) headHold.released = true;
}

function installHeadAnchor() {
    // scroll 不冒泡，但能在 document 的捕获阶段收到；这里先于原版的 #chat 滚动监听执行，
    // 所以原版会看到"不在底部"，自动停止跟随。
    document.addEventListener('scroll', (e) => {
        if (!(e.target instanceof Element) || e.target.id !== 'chat') return;
        if (headRound && !headRound.released && settings().jumpToHead === 'pin') {
            const anchor = headAnchor(headRound);
            if (anchor != null) scrollToHead(anchor);
        } else if (headHold && !headHold.released) {
            if (Date.now() > headHold.until) headHold = null;
            else scrollToHead(headHold.anchor);
        }
    }, { capture: true, passive: true });

    const inChat = e => e.target instanceof Element && Boolean(e.target.closest('#chat'));
    for (const type of ['wheel', 'touchstart']) {
        document.addEventListener(type, (e) => { if (inChat(e)) releaseHead(); }, { capture: true, passive: true });
    }
    // 直接点在 #chat 本身上 = 拖滚动条
    document.addEventListener('pointerdown', (e) => { if (e.target === chatEl()) releaseHead(); }, { capture: true, passive: true });
    document.addEventListener('keydown', (e) => {
        if (!NAV_KEYS.has(e.key)) return;
        const t = e.target;
        if (t instanceof Element && t.closest('input, textarea, select, [contenteditable="true"]')) return;
        releaseHead();
    }, { capture: true });
}

// ---------- 设置面板 ----------

function settingsHtml() {
    return `
<div class="ctxkit_settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>Context Kit · 上下文统计 / 压缩 / 防误滑 / 回复定位 / 缓存命中</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="ctxkit_row ctxkit_btnrow">
        <div class="menu_button" data-act="details">查看上下文</div>
        <div class="menu_button" data-act="compact">立即压缩</div>
        <div class="menu_button" data-act="edit">编辑摘要</div>
        <div class="menu_button" data-act="undo">撤销上次压缩</div>
      </div>

      <h4>上下文统计</h4>
      <label class="checkbox_label"><input type="checkbox" data-key="showBar"> 在输入框上方显示用量条</label>
      <label class="checkbox_label"><input type="checkbox" data-key="refreshOnOpen"> 打开聊天时自动预演统计（不发请求）</label>
      <label class="checkbox_label"><input type="checkbox" data-key="showCache"> 用量条上显示上次请求的提示词缓存命中率</label>

      <h4>压缩</h4>
      <label>保留最近多少条消息不压缩 <input class="text_pole" type="number" min="0" data-key="keepMessages"></label>
      <label>摘要目标长度（字） <input class="text_pole" type="number" min="50" step="50" data-key="summaryWords"></label>
      <label>摘要请求的最大回复 token（0 = 用预设的） <input class="text_pole" type="number" min="0" step="100" data-key="summaryResponseLength"></label>
      <label>单次总结最多送入多少 token 的对话，超过就分几次（0 = 按上下文上限） <input class="text_pole" type="number" min="0" step="1000" data-key="chunkTokens"></label>
      <label>单次总结请求最多等多少秒，超时自动取消（0 = 一直等） <input class="text_pole" type="number" min="0" step="30" data-key="summaryTimeout"></label>
      <label class="checkbox_label"><input type="checkbox" data-key="reviewSummary"> 手动压缩后先让我确认 / 修改摘要</label>
      <label class="checkbox_label"><input type="checkbox" data-key="stripHtml"> 总结前去掉消息里的 HTML 标签（状态栏等）</label>
      <label>上下文快满时
        <select class="text_pole" data-key="autoMode">
          <option value="off">什么都不做</option>
          <option value="notify">提醒我压缩</option>
          <option value="auto">自动压缩（不确认）</option>
        </select>
      </label>
      <label>阈值：占可用预算（窗口 − 预留回复）的 % <input class="text_pole" type="number" min="10" max="100" data-key="autoPercent"></label>
      <label>或者：固定 token 数（填了就优先用它，0 = 用上面的百分比） <input class="text_pole" type="number" min="0" step="1000" data-key="autoTokens"></label>

      <h4>摘要注入位置</h4>
      <label>位置
        <select class="text_pole" data-key="injectPosition">
          <option value="0">系统提示区末尾（默认，同内置总结）</option>
          <option value="2">提示词最前面</option>
          <option value="1">聊天记录中（按深度）</option>
        </select>
      </label>
      <label>深度（仅"聊天记录中"有效） <input class="text_pole" type="number" min="0" data-key="injectDepth"></label>
      <label>角色
        <select class="text_pole" data-key="injectRole">
          <option value="0">system</option>
          <option value="1">user</option>
          <option value="2">assistant</option>
        </select>
      </label>
      <label>注入模板（{{summary}} = 摘要） <textarea class="text_pole" rows="3" data-key="injectTemplate"></textarea></label>

      <h4>总结提示词</h4>
      <label>系统提示 <textarea class="text_pole" rows="2" data-key="systemPrompt"></textarea></label>
      <label>提示词（{{existing}} 旧摘要，{{transcript}} 对话，{{words}} 字数） <textarea class="text_pole" rows="8" data-key="prompt"></textarea></label>
      <div class="menu_button" data-act="restore">恢复默认提示词</div>

      <h4>防误滑</h4>
      <label>消息上的横向滑动手势
        <select class="text_pole" data-key="swipeGuard">
          <option value="generate">禁止滑动生成新回复（仍可滑动浏览已有回复）</option>
          <option value="all">完全禁用滑动手势</option>
          <option value="off">不拦截（原版行为）</option>
        </select>
      </label>
      <label class="checkbox_label"><input type="checkbox" data-key="swipeToast"> 拦截时弹出提示</label>

      <h4>回复定位</h4>
      <label>AI 回复之后
        <select class="text_pole" data-key="jumpToHead">
          <option value="end">输出完成后跳到这条回复的开头</option>
          <option value="pin">输出时就停在开头，内容在下方继续生成</option>
          <option value="off">不处理（原版：停在最底部）</option>
        </select>
      </label>
      <small>输出过程中自己滚动过聊天，就不会再跳。</small>
    </div>
  </div>
</div>`;
}

function syncDrawer() {
    const s = settings();
    $('.ctxkit_settings [data-key]').each(function () {
        const key = this.dataset.key;
        if (this === document.activeElement) return;
        if (this.type === 'checkbox') this.checked = Boolean(s[key]);
        else this.value = s[key];
    });
}

function bindSettings() {
    const s = settings();
    const $root = $(settingsHtml());
    $('#extensions_settings2').append($root);

    syncDrawer();

    $root.on('input change', '[data-key]', function () {
        const key = this.dataset.key;
        let v;
        if (this.type === 'checkbox') v = this.checked;
        else if (this.type === 'number' || ['injectPosition', 'injectRole'].includes(key)) v = Number(this.value);
        else v = this.value;
        if (this.type === 'number' && !Number.isFinite(v)) return;
        settings()[key] = v;
        // 改百分比时清掉固定 token 阈值，否则百分比不生效
        if (key === 'autoPercent' && Number(settings().autoTokens) > 0) {
            settings().autoTokens = 0;
            $root.find('[data-key="autoTokens"]').val(0);
        }
        ctx().saveSettingsDebounced();
        if (key.startsWith('inject')) applyInjection();
        if (['showBar', 'showCache', 'autoPercent', 'autoTokens', 'autoMode'].includes(key)) renderBar();
    });

    $root.on('click', '[data-act]', function () {
        const act = this.dataset.act;
        if (act === 'details') showDetails();
        else if (act === 'compact') compact();
        else if (act === 'edit') editSummary();
        else if (act === 'undo') undoLast();
        else if (act === 'restore') {
            const st = settings();
            st.prompt = DEFAULT_PROMPT;
            st.systemPrompt = DEFAULT_SYSTEM_PROMPT;
            st.injectTemplate = DEFAULT_TEMPLATE;
            $root.find('[data-key="prompt"]').val(st.prompt);
            $root.find('[data-key="systemPrompt"]').val(st.systemPrompt);
            $root.find('[data-key="injectTemplate"]').val(st.injectTemplate);
            ctx().saveSettingsDebounced();
            applyInjection();
        }
    });
}

function registerCommands() {
    const c = ctx();
    const { SlashCommandParser, SlashCommand, SlashCommandNamedArgument, ARGUMENT_TYPE } = c;
    if (!SlashCommandParser || !SlashCommand) return;
    try {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'ctx',
            callback: async () => { await showDetails(); return ''; },
            helpString: '显示当前聊天的上下文用量（Context Kit）。',
        }));
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'compact',
            callback: async (args) => {
                const keep = args?.keep !== undefined && args.keep !== '' ? Number(args.keep) : undefined;
                await compact({ keep });
                return '';
            },
            namedArgumentList: [
                SlashCommandNamedArgument.fromProps({ name: 'keep', description: '保留最近多少条消息原文', typeList: [ARGUMENT_TYPE.NUMBER] }),
            ],
            helpString: '把较早的消息压缩成摘要并隐藏（Context Kit）。例：/compact keep=6',
        }));
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'compact-undo',
            callback: async () => { await undoLast(); return ''; },
            helpString: '撤销上一次压缩（Context Kit）。',
        }));
    } catch (e) {
        console.warn(LOG, 'slash command registration failed', e);
    }
}

// ---------- 初始化 ----------

let initialized = false;
function init() {
    if (initialized) return;
    initialized = true;
    const c = ctx();
    const es = c.eventSource;
    const et = c.eventTypes ?? c.event_types;

    settings();
    bindSettings();
    registerCommands();
    installSwipeGuard();
    installHeadAnchor();

    es.on(et.GENERATION_STARTED, (type, _opts, dryRun) => {
        armed = { type, dryRun: Boolean(dryRun) };
        if (!dryRun && type !== 'quiet') realGenerating = true;
        if (!dryRun) beginHeadRound(type);
    });
    // 只有主生成流程（含 dry-run）会发 GENERATE_AFTER_DATA；generateRaw / 本插件自己的总结请求不会。
    es.on(et.GENERATE_AFTER_DATA, (data, dryRun) => {
        const a = armed;
        armed = null;
        if (!a || a.type === 'quiet') return;
        pendingMeasure = measure(data, Boolean(dryRun)).catch(e => console.warn(LOG, 'measure failed', e));
    });
    es.on(et.GENERATION_ENDED, () => {
        onGenerationEnded();
        if (!headRound?.group) finishHeadRound();
    });
    // 群聊：整轮所有角色说完才算结束（旧版本没有这两个事件时，退回按单次生成处理）
    if (et.GROUP_WRAPPER_STARTED && et.GROUP_WRAPPER_FINISHED) {
        es.on(et.GROUP_WRAPPER_STARTED, (e) => beginHeadRound(e?.type, { group: true }));
        es.on(et.GROUP_WRAPPER_FINISHED, () => finishHeadRound());
    }
    es.on(et.GENERATION_STOPPED, () => { realGenerating = false; renderBar(); });
    es.on(et.CHAT_CHANGED, () => {
        lastUsage = null;
        realGenerating = false;
        headRound = null;
        headHold = null;
        clearTimeout(headTimer);
        applyInjection();
        renderBar();
        if (settings().refreshOnOpen && hasChat()) scheduleRefresh(1200);
    });
    es.on(et.MESSAGE_DELETED, () => { renderBar(); if (hasChat()) scheduleRefresh(1500); });
    // 切换 swipe 会换成另一次请求的缓存数据
    if (et.MESSAGE_SWIPED) es.on(et.MESSAGE_SWIPED, () => renderBar());

    applyInjection();
    renderBar();
    if (settings().refreshOnOpen && hasChat()) scheduleRefresh(1500);
    console.log(LOG, 'loaded');
}

(function boot() {
    const c = ctx();
    const es = c.eventSource;
    const et = c.eventTypes ?? c.event_types;
    // APP_READY 对晚注册的监听器会自动触发；兜底再在 DOM ready 后尝试一次。
    es.on(et.APP_READY, init);
    $(() => setTimeout(() => { if (document.getElementById('extensions_settings2')) init(); }, 3000));
})();
