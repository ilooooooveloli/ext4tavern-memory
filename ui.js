// Context Kit — 纯渲染函数（不依赖 SillyTavern，可单独预览）

export const COLORS = {
    chat: '#5b8def',
    system: '#e07a3f',
    summary: '#3fb39b',
    reserve: '#8f8f8f',
    buffer: '#6b6b6b',
};

export function fmt(n) {
    n = Math.round(Number(n) || 0);
    const a = Math.abs(n);
    if (a < 1000) return String(n);
    if (a < 1e6) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
    return (n / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M';
}

export function pct(v, total) {
    const p = (Number(v) || 0) / Math.max(1, Number(total) || 0) * 100;
    return `${p.toFixed(1)}%`;
}

export function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[ch]));
}

/**
 * 触发压缩/提醒的 token 数。autoTokens > 0 时用固定值，否则按可用预算的百分比。
 * @param {number} budget 可用预算（窗口 - 预留回复）
 * @param {{autoPercent?:number, autoTokens?:number}} s
 */
export function thresholdOf(budget, s) {
    const t = Number(s.autoTokens) || 0;
    if (t > 0) return Math.min(t, budget);
    return Math.round(budget * (Number(s.autoPercent) || 85) / 100);
}

/** 把"75%""60000""60K"解析成 { autoPercent } 或 { autoTokens }，无效返回 null。 */
export function parseThreshold(input) {
    const str = String(input ?? '').trim().replace(/\s+/g, '').replace(/，/g, '');
    let m = str.match(/^(\d+(?:\.\d+)?)%$/);
    if (m) {
        const p = Number(m[1]);
        return p >= 10 && p <= 100 ? { autoPercent: Math.round(p), autoTokens: 0 } : null;
    }
    m = str.match(/^(\d+(?:\.\d+)?)([kKmM万]?)$/);
    if (!m) return null;
    const mult = { k: 1e3, K: 1e3, m: 1e6, M: 1e6, '万': 1e4, '': 1 }[m[2]];
    const t = Math.round(Number(m[1]) * mult);
    return t >= 1000 ? { autoTokens: t } : null;
}

/**
 * 计算各分段。所有百分比都相对于整个上下文窗口（max）。
 * @param {object} u lastUsage
 * @param {{autoMode:string, autoPercent:number}} auto
 */
export function computeSegments(u, auto) {
    const max = Math.max(1, u.max);
    const summary = Math.min(u.summary || 0, u.used);
    let parts;
    if (u.isChat) {
        parts = [
            { key: 'chat', label: '对话记录', value: u.conversation },
            { key: 'system', label: '系统设定', title: '预设、角色卡、世界书、作者注释等 system 内容', value: Math.max(0, u.system - summary) },
            { key: 'summary', label: '压缩摘要', value: summary },
        ];
    } else {
        parts = [
            { key: 'chat', label: '提示词', title: '文本补全模式下无法细分各部分', value: Math.max(0, u.used - summary) },
            { key: 'summary', label: '压缩摘要', value: summary },
        ];
    }
    const threshold = auto.autoMode === 'off' ? u.budget : thresholdOf(u.budget, auto);
    const buffer = auto.autoMode === 'off' ? 0 : Math.max(0, u.budget - Math.max(u.used, threshold));
    const free = Math.max(0, max - u.used - u.reserve - buffer);
    return { parts, reserve: u.reserve, buffer, free, threshold, untilThreshold: threshold - u.used };
}

/** 一条回复上记录的缓存用量；缺失或数字不合理 = 未知（不是 0%）。 */
export function readPromptCache(message) {
    const c = message?.extra?.prompt_cache;
    const input = Number(c?.input_tokens);
    const cached = Number(c?.cached_tokens);
    if (!(input > 0) || !Number.isFinite(cached) || cached < 0 || cached > input) return null;
    return { input, cached };
}

/**
 * 汇总当前聊天的提示词缓存命中情况。数据来自 TauriTavern 写在每条回复上的 extra.prompt_cache
 * （= 产生这条回复的那次请求）。命中率按 token 加权：Σ命中 / Σ输入。
 * @param {object[]} chat
 * @param {number} recentN 最近多少次请求参与"最近"统计和趋势图
 */
export function computeCacheStats(chat, recentN = 20) {
    const points = [];
    let last = null;
    let lastSeen = false;
    for (let i = (chat?.length ?? 0) - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_user) continue;
        const pc = readPromptCache(m);
        // "上次请求"只看最新一条 AI 回复；它没有数据就是未知，不拿更早的冒充。
        if (!lastSeen && !m.is_system) {
            lastSeen = true;
            last = pc ? { index: i, ...pc } : null;
        }
        if (pc) points.push({ index: i, ...pc });
    }
    if (!points.length) return null;
    points.reverse();
    const sum = arr => arr.reduce((a, p) => ({ input: a.input + p.input, cached: a.cached + p.cached }), { input: 0, cached: 0 });
    const recent = points.slice(-recentN);
    return { last, recent: { n: recent.length, ...sum(recent) }, all: { n: points.length, ...sum(points) }, trend: recent };
}

export function rateOf(x) {
    return x && x.input > 0 ? x.cached / x.input : null;
}

export function fmtRate(r) {
    return r == null ? '—' : `${Math.round(r * 100)}%`;
}

function cacheSection(cache) {
    const title = '<div class="ctxkit_sgroup ctxkit_cache_title">提示词缓存</div>';
    if (!cache) {
        return `${title}<div class="ctxkit_hint">这个聊天里还没有缓存数据。需要 TauriTavern 2.3 以上，并且服务商在响应里返回缓存用量（Claude 要先在 API 设置里开启"提示词缓存"）。</div>`;
    }
    const line = (label, x, hint) => `<div class="ctxkit_r" title="${escapeHtml(hint)}">
        <i class="ctxkit_sw" style="--c:${COLORS.summary}"></i><span class="ctxkit_nm">${label}</span>
        <span class="ctxkit_v">${x ? `${fmt(x.cached)} / ${fmt(x.input)}` : '未返回'}</span><span class="ctxkit_p">${fmtRate(rateOf(x))}</span></div>`;
    const bars = cache.trend.map(p => {
        const r = p.cached / p.input;
        return `<i title="#${p.index} · ${fmtRate(r)}（${fmt(p.cached)} / ${fmt(p.input)}）" style="--h:${Math.max(4, r * 100).toFixed(1)}%;--o:${r > 0 ? 1 : 0.35}"></i>`;
    }).join('');
    return `${title}
        <div class="ctxkit_rows">
            ${line('上次请求', cache.last, '产生最新这条回复的请求里，从缓存读取的输入 token 占比')}
            ${line(`最近 ${cache.recent.n} 次`, cache.recent, '按 token 加权：命中总数 / 输入总数')}
            ${cache.all.n > cache.recent.n ? line(`本聊天全部 ${cache.all.n} 次`, cache.all, '按 token 加权：命中总数 / 输入总数') : ''}
        </div>
        ${cache.trend.length > 1 ? `<div class="ctxkit_spark" title="最近 ${cache.trend.length} 次请求的命中率，左旧右新">${bars}</div>` : ''}
        <div class="ctxkit_hint">只有和上次请求开头一致的部分能命中。压缩、编辑摘要、换预设或世界书条目变化后，下一次命中率会掉下来，属于正常现象。</div>`;
}

function row(color, label, value, total, { muted = false, title = '' } = {}) {
    return `<div class="ctxkit_r${muted ? ' ctxkit_muted' : ''}"${title ? ` title="${escapeHtml(title)}"` : ''}>
        <i class="ctxkit_sw" style="--c:${color}"></i><span class="ctxkit_nm">${label}</span>
        <span class="ctxkit_v">${fmt(value)}</span><span class="ctxkit_p">${pct(value, total)}</span></div>`;
}

function thresholdOptions(m) {
    const budget = m.limits.budget;
    const tokens = Number(m.autoTokens) || 0;
    const curP = tokens > 0 ? null : Number(m.autoPercent);
    const percents = [50, 60, 70, 75, 80, 85, 90, 95];
    if (curP && !percents.includes(curP)) percents.push(curP);
    const presets = [16000, 24000, 32000, 48000, 64000, 96000, 128000, 192000, 256000, 512000].filter(t => t < budget);
    if (tokens > 0 && !presets.includes(tokens)) presets.push(tokens);
    const opt = (v, label, sel) => `<option value="${v}"${sel ? ' selected' : ''}>${label}</option>`;
    return `<optgroup label="按比例">${percents.sort((a, b) => a - b).map(p => opt(`p${p}`, `${p}%（${fmt(budget * p / 100)}）`, p === curP)).join('')}</optgroup>`
        + `<optgroup label="固定 token 数">${presets.sort((a, b) => a - b).map(t => opt(`t${t}`, `${fmt(t)}${t >= budget ? '（超过可用预算）' : ''}`, t === tokens)).join('')}</optgroup>`
        + opt('custom', '自定义…', false);
}

function settingsSection(m) {
    const st = m.settings || {};
    const num = (key, unit, attrs = '') => `<span class="ctxkit_num"><input type="number" data-set="${key}" value="${escapeHtml(st[key])}" ${attrs}>${unit ? `<em>${unit}</em>` : ''}</span>`;
    const tog = key => `<input type="checkbox" class="ctxkit_toggle" data-set="${key}"${st[key] ? ' checked' : ''}>`;
    const sel = (key, opts) => `<span class="ctxkit_sel"><select data-set="${key}">${opts.map(([v, l]) => `<option value="${v}"${String(st[key]) === String(v) ? ' selected' : ''}>${l}</option>`).join('')}</select></span>`;
    const line = (label, ctl, hint = '') => `<label class="ctxkit_s"><span class="ctxkit_s_l">${label}${hint ? `<small>${hint}</small>` : ''}</span>${ctl}</label>`;
    return `<details class="ctxkit_fold ctxkit_settings_fold"${m.settingsOpen ? ' open' : ''}>
        <summary><span class="ctxkit_chev"></span><span class="ctxkit_nm">设置</span><span class="ctxkit_v"></span></summary>
        <div class="ctxkit_srows">
            <div class="ctxkit_sgroup">压缩</div>
            ${line('保留最近原文', num('keepMessages', '条', 'min="0" step="1"'), '这些消息不会被压缩')}
            ${line('摘要目标长度', num('summaryWords', '字', 'min="50" step="50"'))}
            ${line('摘要最大回复', num('summaryResponseLength', 'token', 'min="0" step="100"'), '0 = 用预设的回复长度')}
            ${line('单次最多送入', num('chunkTokens', 'token', 'min="0" step="1000"'), '超过就分几次总结，0 = 按上下文上限')}
            ${line('单次请求超时', num('summaryTimeout', '秒', 'min="0" step="30"'), '超时自动取消，0 = 一直等')}
            ${line('压缩前让我确认摘要', tog('reviewSummary'))}
            ${line('总结前去掉 HTML', tog('stripHtml'), '状态栏、样式代码等')}
            <div class="ctxkit_sgroup">显示</div>
            ${line('输入框上方显示用量条', tog('showBar'))}
            ${line('用量条上显示缓存命中率', tog('showCache'), '上次请求的命中率')}
            ${line('打开聊天时自动统计', tog('refreshOnOpen'), '本地预演，不发请求')}
            <div class="ctxkit_sgroup">防误滑</div>
            ${line('消息上的横向滑动', sel('swipeGuard', [['generate', '禁止滑动生成'], ['all', '全部禁用'], ['off', '不拦截']]))}
            ${line('拦截时提示', tog('swipeToast'))}
            <div class="ctxkit_sgroup">回复定位</div>
            ${line('AI 回复之后', sel('jumpToHead', [['end', '完成后跳到开头'], ['pin', '输出时停在开头'], ['off', '停在底部']]), '自己滚动过就不跳')}
            <div class="ctxkit_hint">总结提示词、摘要注入位置等高级设置在 扩展 → Context Kit。</div>
        </div>
    </details>`;
}

function countRow(label, count, { danger = false } = {}) {
    return `<div class="ctxkit_r ctxkit_muted${danger && count > 0 ? ' ctxkit_danger' : ''}">
        <i class="ctxkit_sw ctxkit_sw_dim"></i><span class="ctxkit_nm">${label}</span>
        <span class="ctxkit_v">${count} 条</span><span class="ctxkit_p">—</span></div>`;
}

/**
 * @param {object} m
 * @param {object|null} m.usage
 * @param {{max:number, reserve:number, budget:number}} m.limits
 * @param {string} m.autoMode off|notify|auto
 * @param {number} m.autoPercent
 * @param {{total:number, compacted:number, hidden:number}} m.stats
 * @param {number} m.truncated
 * @param {{text:string, count:number}|null} m.summary
 * @param {boolean} m.summaryMissing
 * @param {ReturnType<typeof computeCacheStats>} m.cache
 */
export function renderDetails(m) {
    const u = m.usage;
    const autoCtl = `
        <span class="ctxkit_auto_ctl">
            <span class="ctxkit_sel"><select data-set="autoMode">
                <option value="notify"${m.autoMode === 'notify' ? ' selected' : ''}>提醒</option>
                <option value="auto"${m.autoMode === 'auto' ? ' selected' : ''}>自动</option>
                <option value="off"${m.autoMode === 'off' ? ' selected' : ''}>关闭</option>
            </select></span>
            <span class="ctxkit_sel${m.autoMode === 'off' ? ' ctxkit_disabled' : ''}"><select data-set="threshold"${m.autoMode === 'off' ? ' disabled' : ''}>${thresholdOptions(m)}</select></span>
        </span>`;

    let body;
    if (u) {
        const seg = computeSegments(u, m);
        const total = u.max;
        const meter = [
            ...seg.parts.map(p => ({ c: COLORS[p.key], v: p.value })),
            { c: COLORS.reserve, v: seg.reserve, cls: 'ctxkit_m_res' },
            { c: COLORS.buffer, v: seg.buffer, cls: 'ctxkit_m_buf' },
        ].filter(x => x.v > 0)
            .map(x => `<i class="${x.cls || ''}" style="--c:${x.c};flex-basis:${(x.v / Math.max(1, total) * 100).toFixed(3)}%"></i>`).join('');

        const footerLeft = m.autoMode === 'off'
            ? (seg.untilThreshold > 0 ? `距离开始截断还有 ${fmt(seg.untilThreshold)}` : '已经开始截断旧消息')
            : (seg.untilThreshold > 0 ? `距离${m.autoMode === 'auto' ? '自动压缩' : '压缩提醒'}还有 ${fmt(seg.untilThreshold)}` : `已超过${m.autoMode === 'auto' ? '自动压缩' : '提醒'}阈值`);

        body = `
            <div class="ctxkit_head">
                <span class="ctxkit_used">${Math.round(u.used / Math.max(1, total) * 100)}% 已用${u.estimated ? '<small>≈</small>' : ''}</span>
                <span class="ctxkit_frac">${fmt(u.used)} / ${fmt(total)}</span>
            </div>
            <div class="ctxkit_meter">${meter}</div>
            <div class="ctxkit_auto"><span>上下文满到</span>${autoCtl}</div>
            <div class="ctxkit_hint">阈值越低，越早把旧消息总结成摘要，每次请求越省 token；越高保留的原文越多。</div>

            <div class="ctxkit_rows">
                ${seg.parts.map(p => row(COLORS[p.key], p.label, p.value, total, { title: p.title || '' })).join('')}
            </div>
            <div class="ctxkit_rows">
                ${row(COLORS.reserve, '预留给回复', seg.reserve, total, { title: '最大回复长度，提示词不能占用这部分' })}
                ${m.autoMode !== 'off' ? row(COLORS.buffer, '压缩缓冲', seg.buffer, total, { title: '阈值到可用上限之间的空间' }) : ''}
                ${row('transparent', '剩余空间', seg.free, total)}
            </div>
            <div class="ctxkit_footer">
                <span class="ctxkit_until${seg.untilThreshold <= 0 ? ' ctxkit_danger' : ''}">${footerLeft}</span>
                <button type="button" class="ctxkit_btn" data-act="compact">压缩会话</button>
            </div>`;
    } else {
        body = `
            <div class="ctxkit_head">
                <span class="ctxkit_used">— 已用</span>
                <span class="ctxkit_frac">? / ${fmt(m.limits.max)}</span>
            </div>
            <div class="ctxkit_meter"></div>
            <div class="ctxkit_auto"><span>上下文满到</span>${autoCtl}</div>
            <div class="ctxkit_hint">还没有统计数据。点下方"刷新"预演一次提示词（不会发送请求）。</div>
            <div class="ctxkit_footer">
                <span class="ctxkit_until"></span>
                <button type="button" class="ctxkit_btn" data-act="compact">压缩会话</button>
            </div>`;
    }

    const warn = [];
    if (m.truncated > 0) warn.push(`上次生成时有 <b>${m.truncated}</b> 条较早的消息超出上下文，被静默截断，没有发给模型。`);
    if (m.summaryMissing) warn.push('压缩摘要<b>没有出现在</b>本次提示词里（常见原因：预设关闭了 Main Prompt）。到 Context Kit 设置里把注入位置改成"聊天记录中"或"提示词最前面"。');

    const summary = m.summary
        ? `<details class="ctxkit_fold"><summary><span class="ctxkit_chev"></span><span class="ctxkit_nm">当前压缩摘要</span><span class="ctxkit_v">${m.summary.count} 次 · ${m.summary.text.length} 字</span></summary>
            <div class="ctxkit_summary_text">${escapeHtml(m.summary.text)}</div></details>`
        : '';

    const source = u
        ? `${u.dryRun ? '预演的下一次请求' : '上一次实际请求'} · ${new Date(u.at).toLocaleTimeString()} · 本地分词器估算`
        : '';

    return `
        <div class="ctxkit_panel">
            <div class="ctxkit_title">上下文</div>
            ${body}
            ${warn.map(w => `<div class="ctxkit_warn">${w}</div>`).join('')}
            <div class="ctxkit_rows">
                ${countRow('已压缩隐藏的消息', m.stats.compacted)}
                ${countRow('手动隐藏的消息', m.stats.hidden)}
                ${countRow('被截断未发送的消息', m.truncated, { danger: true })}
            </div>
            ${cacheSection(m.cache)}
            ${summary}
            ${settingsSection(m)}
            <div class="ctxkit_links">
                <a data-act="refresh">刷新</a><span>·</span><a data-act="edit">编辑摘要</a><span>·</span><a data-act="undo">撤销上次压缩</a>
            </div>
            ${source ? `<div class="ctxkit_source">${source}</div>` : ''}
        </div>`;
}
