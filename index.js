/**
 * SillyTavern Extension: Vertex Region Switcher & 429 Auto-Retry
 * 1. Quick region chips under #vertexai_region, in the Extensions Menu (🪄), and optional floating pill.
 * 2. Automatic 429 / RESOURCE_EXHAUSTED detection with configurable retry & region failover.
 */

const MODULE_NAME = 'vertex_region_switcher';
const BASE_URL = new URL('.', import.meta.url).href;

const DEFAULT_SETTINGS = Object.freeze({
    regions: ['global', 'eu', 'us'],
    showApiBar: true,
    showExtMenu: true,
    showFloatingPill: false,
    autoRetryEnabled: true,
    autoSwitchRegion: true,
    preferPrimaryRegion: true,
    primaryRegion: '', // 留空则默认取 regions[0]（例如 global）
    retryDelaySec: 3,
    maxRetriesPerRegion: 1,
    paygoSyncEnabled: true,
    flexModels: ['gemini-3.1-pro-preview', 'gemini-3.8-flash'],
    floatingPillPos: null, // { left: number, top: number }
});

const RATE_LIMIT_PATTERNS = [
    /\b429\b/i,
    /RESOURCE_EXHAUSTED/i,
    /Too Many Requests/i,
    /Quota exceeded/i,
    /rate\s*limit/i,
];

const PROTECT_MIN_CHARS = 15;

const retryState = {
    retryCountInCurrentRegion: 0,
    regionsTriedInCycle: 0,
    triedFallbackRegions: new Set(),
    hasTriedPrimary: false,
    pendingTimer: null,
    countdownInterval: null,
    countdownRemainingSec: 0,
    countdownLabel: '',
    last429HandledAt: 0,
    isAutoTriggering: false,
};

const generationSession = {
    active: false,
    startedAt: 0,
    lastEndedAt: 0,
    chatLengthAtStart: 0,
    lastMsgIsUserAtStart: true,
    lastMsgTextAtStart: '',
    lastSwipeIdAtStart: 0,
    streamCharCount: 0,
};

function getContext() {
    if (window.SillyTavern && typeof window.SillyTavern.getContext === 'function') {
        return window.SillyTavern.getContext();
    }
    return null;
}

function getSettings() {
    const ctx = getContext();
    if (!ctx) return { ...DEFAULT_SETTINGS };

    if (!ctx.extensionSettings[MODULE_NAME]) {
        ctx.extensionSettings[MODULE_NAME] = { ...DEFAULT_SETTINGS, regions: [...DEFAULT_SETTINGS.regions] };
    }

    const s = ctx.extensionSettings[MODULE_NAME];
    for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
        if (s[key] === undefined) {
            s[key] = Array.isArray(val) ? [...val] : val;
        }
    }
    if (!Array.isArray(s.regions) || s.regions.length === 0) {
        s.regions = [...DEFAULT_SETTINGS.regions];
    }
    if (!Array.isArray(s.flexModels)) {
        s.flexModels = [...DEFAULT_SETTINGS.flexModels];
    }
    return s;
}

function saveSettings() {
    const ctx = getContext();
    if (ctx && typeof ctx.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
    }
}

function parseRegionsText(text) {
    const list = String(text || '')
        .split(/[,，\n\r]+/)
        .map((item) => item.trim())
        .filter(Boolean);

    // 去重并保持顺序
    const unique = [];
    for (const r of list) {
        if (!unique.includes(r)) unique.push(r);
    }
    return unique.length > 0 ? unique : [...DEFAULT_SETTINGS.regions];
}

function parseFlexModelsText(text) {
    const list = String(text || '')
        .split(/[,，\n\r]+/)
        .map((item) => item.trim())
        .filter(Boolean);

    const unique = [];
    for (const m of list) {
        if (!unique.includes(m)) unique.push(m);
    }
    return unique;
}

function getRegionInput() {
    return document.getElementById('vertexai_region');
}

function getCurrentRegion() {
    const input = getRegionInput();
    return input ? String(input.value || '').trim() : '';
}

function normalizeModelName(name) {
    return String(name || '')
        .trim()
        .replace(/^(?:models\/|google\/)/i, '')
        .toLowerCase();
}

function getCurrentVertexModel() {
    const select = document.getElementById('model_vertexai_select');
    if (select && select.value) {
        return String(select.value).trim();
    }
    const ctx = getContext();
    const fallback = ctx?.chatCompletionSettings?.vertexai_model;
    return fallback ? String(fallback).trim() : '';
}

function isFlexPreferredModel(modelName, settings) {
    const normalized = normalizeModelName(modelName);
    if (!normalized) return false;
    const list = Array.isArray(settings.flexModels) ? settings.flexModels : [];
    return list.some((item) => normalizeModelName(item) === normalized);
}

/**
 * 与 ST-Vertex-PayGo 插件联动：
 * - 当前在 global 且命中 Flex 模型列表 -> standard 自动升为 flex（保留手动 priority）
 * - 当前在非 global（如 eu/us） -> 强制切回 standard（避免被 PayGo 拦截）
 * - 当前在 global 但模型不在 Flex 列表 -> 若当前是 flex 则自动切回 standard（保留手动 priority）
 */
function syncPayGoTier({ silent = false } = {}) {
    const settings = getSettings();
    if (!settings.paygoSyncEnabled) return false;
    if (!isUsingVertexAi()) return false;

    const tierSelect = document.getElementById('vertex-paygo-tier');
    if (!tierSelect) return false;

    const currentTier = String(tierSelect.value || '').trim().toLowerCase();
    const currentRegion = getCurrentRegion().toLowerCase();
    const currentModel = getCurrentVertexModel();
    const isGlobal = currentRegion === 'global';
    const wantFlex = isGlobal && isFlexPreferredModel(currentModel, settings);

    let targetTier = null;
    if (!isGlobal) {
        // eu / us 等非 global 区域不支持 Flex / Priority
        if (currentTier !== 'standard') {
            targetTier = 'standard';
        }
    } else if (wantFlex) {
        // global + 命中 Flex 模型：仅在 standard 时切到 flex，尊重手动 priority
        if (currentTier === 'standard') {
            targetTier = 'flex';
        }
    } else {
        // global + 非 Flex 模型（如 Gemini 4）：若停留在 flex 则切回 standard，尊重手动 priority
        if (currentTier === 'flex') {
            targetTier = 'standard';
        }
    }

    if (!targetTier || targetTier === currentTier) return false;

    const hasOption = Array.from(tierSelect.options || []).some((opt) => opt.value === targetTier);
    if (!hasOption) return false;

    tierSelect.value = targetTier;
    tierSelect.dispatchEvent(new Event('change', { bubbles: true }));
    if (window.jQuery) {
        window.jQuery(tierSelect).trigger('change');
    }

    if (!silent && window.toastr) {
        const label = targetTier === 'flex' ? 'Flex' : 'Standard';
        toastr.info(`已自动联动 PayGo 层级：${label}`, 'Vertex PayGo 联动', { timeOut: 1600 });
    }
    return true;
}

function isUsingVertexAi() {
    const mainApi = document.getElementById('main_api');
    if (mainApi && mainApi.value && mainApi.value !== 'openai') {
        return false;
    }
    const source = document.getElementById('chat_completion_source');
    if (source && source.value) {
        return source.value === 'vertexai';
    }
    return Boolean(getRegionInput());
}

/**
 * 将指定区域写入 #vertexai_region 并触发 SillyTavern 内部保存事件
 */
function applyRegion(region, { silent = false, resetRetry = true } = {}) {
    const input = getRegionInput();
    if (!input) {
        if (!silent && window.toastr) {
            toastr.warning('未找到 Vertex 区域输入框 (#vertexai_region)', 'Vertex 切区');
        }
        return false;
    }

    const trimmed = String(region || '').trim();
    if (!trimmed) return false;

    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (nativeSetter) {
        nativeSetter.call(input, trimmed);
    } else {
        input.value = trimmed;
    }

    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    if (window.jQuery) {
        window.jQuery(input).trigger('input').trigger('change');
    }

    if (resetRetry) {
        cancelPendingRetry(false);
        resetRetryCounters();
    }

    // 切区后同步联动 ST-Vertex-PayGo 服务层级
    syncPayGoTier({ silent });

    refreshAllUi();

    if (!silent && window.toastr) {
        toastr.success(`已切换 Vertex 区域：${trimmed}`, 'Vertex 切区', { timeOut: 1600 });
    }
    return true;
}

/**
 * 循环切换到下一个区域
 */
function cycleNextRegion({ silent = false, resetRetry = true } = {}) {
    const settings = getSettings();
    const regions = settings.regions;
    if (!regions.length) return null;

    const current = getCurrentRegion();
    const idx = regions.indexOf(current);
    const nextRegion = idx === -1 ? regions[0] : regions[(idx + 1) % regions.length];

    applyRegion(nextRegion, { silent, resetRetry });
    return nextRegion;
}

/* ==========================================================================
   UI Rendering: API Panel Bar, Extensions Menu (🪄), Floating Pill
   ========================================================================== */

function createRegionChip(region, currentRegion, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'vrs-chip';
    if (region === currentRegion) {
        btn.classList.add('vrs-active');
    }
    btn.textContent = region;
    btn.title = `切换 Vertex 区域为 ${region}`;
    btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick(region);
    });
    return btn;
}

function renderApiBar() {
    const settings = getSettings();
    const input = getRegionInput();
    let bar = document.getElementById('vrs_api_bar');

    if (!settings.showApiBar || !input) {
        if (bar) bar.remove();
        return;
    }

    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'vrs_api_bar';
        bar.className = 'vrs-api-bar';

        // 如果输入框在一个横向 flex 容器中，插在父容器下方以免挤变形
        const parent = input.parentElement;
        const parentStyle = parent ? window.getComputedStyle(parent) : null;
        const isRowFlex =
            parent &&
            (parent.classList.contains('flex-container') ||
                (parentStyle && parentStyle.display.includes('flex') && parentStyle.flexDirection === 'row'));

        if (isRowFlex && parent.parentElement) {
            parent.insertAdjacentElement('afterend', bar);
        } else {
            input.insertAdjacentElement('afterend', bar);
        }
    }

    const current = getCurrentRegion();
    bar.innerHTML = '';

    const label = document.createElement('span');
    label.className = 'vrs-api-bar-label';
    label.textContent = '快捷切区:';
    bar.appendChild(label);

    for (const region of settings.regions) {
        bar.appendChild(
            createRegionChip(region, current, (r) => {
                applyRegion(r);
            }),
        );
    }
}

function renderExtMenu() {
    const settings = getSettings();
    const menu = document.getElementById('extensionsMenu');
    let item = document.getElementById('vrs_ext_menu_item');

    if (!settings.showExtMenu || !menu) {
        if (item) item.remove();
        return;
    }

    if (!item) {
        item = document.createElement('div');
        item.id = 'vrs_ext_menu_item';
        item.className = 'list-group-item flex-container';
        item.title = '点击循环切换 Vertex 区域，或直接点击下方区域按钮';
        item.addEventListener('click', (e) => {
            // 如果点的是具体区域胶囊，由胶囊自己处理
            if (e.target.closest('.vrs-chip')) return;
            e.preventDefault();
            e.stopPropagation();
            cycleNextRegion();
        });
        menu.appendChild(item);
    }

    const current = getCurrentRegion() || '未设置';
    item.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'vrs-ext-menu-header';

    const title = document.createElement('div');
    title.className = 'vrs-ext-menu-title';
    title.innerHTML = '<i class="fa-solid fa-globe"></i><span>Vertex 区域</span>';

    const currentBadge = document.createElement('span');
    currentBadge.className = 'vrs-ext-menu-current';
    currentBadge.textContent = `[${current}]`;

    header.appendChild(title);
    header.appendChild(currentBadge);
    item.appendChild(header);

    const chipsWrap = document.createElement('div');
    chipsWrap.className = 'vrs-ext-menu-chips';
    for (const region of settings.regions) {
        chipsWrap.appendChild(
            createRegionChip(region, current, (r) => {
                applyRegion(r);
            }),
        );
    }
    item.appendChild(chipsWrap);
}

function clampPillPosition(left, top, el) {
    const margin = 8;
    const width = el.offsetWidth || 90;
    const height = el.offsetHeight || 30;
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    const maxTop = Math.max(margin, window.innerHeight - height - margin);
    return {
        left: Math.min(Math.max(margin, left), maxLeft),
        top: Math.min(Math.max(margin, top), maxTop),
    };
}

function applyPillSavedPosition(pill) {
    const settings = getSettings();
    if (settings.floatingPillPos && typeof settings.floatingPillPos.left === 'number') {
        const clamped = clampPillPosition(settings.floatingPillPos.left, settings.floatingPillPos.top, pill);
        pill.style.left = `${clamped.left}px`;
        pill.style.top = `${clamped.top}px`;
        pill.style.right = 'auto';
        pill.style.bottom = 'auto';
    }
}

function bindFloatingPillEvents(pill) {
    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;
    let moved = false;

    pill.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        pointerId = e.pointerId;
        pill.setPointerCapture(pointerId);
        const rect = pill.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        originLeft = rect.left;
        originTop = rect.top;
        moved = false;
        pill.classList.add('vrs-dragging');
    });

    pill.addEventListener('pointermove', (e) => {
        if (pointerId !== e.pointerId) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (!moved && Math.hypot(dx, dy) > 6) {
            moved = true;
        }
        if (moved) {
            const clamped = clampPillPosition(originLeft + dx, originTop + dy, pill);
            pill.style.left = `${clamped.left}px`;
            pill.style.top = `${clamped.top}px`;
            pill.style.right = 'auto';
            pill.style.bottom = 'auto';
        }
    });

    const finishDrag = (e) => {
        if (pointerId !== e.pointerId) return;
        try {
            pill.releasePointerCapture(pointerId);
        } catch {
            // ignore
        }
        pointerId = null;
        pill.classList.remove('vrs-dragging');

        if (moved) {
            const rect = pill.getBoundingClientRect();
            const settings = getSettings();
            settings.floatingPillPos = { left: Math.round(rect.left), top: Math.round(rect.top) };
            saveSettings();
        } else if (retryState.pendingTimer) {
            // 倒计时期间点击悬浮胶囊 -> 立即紧急停止自动重刷
            cancelPendingRetry(true);
            resetRetryCounters();
        } else {
            cycleNextRegion();
        }
    };

    pill.addEventListener('pointerup', finishDrag);
    pill.addEventListener('pointercancel', finishDrag);
}

function renderCancelBanner() {
    let banner = document.getElementById('vrs_cancel_banner');
    if (!retryState.pendingTimer) {
        if (banner) banner.remove();
        return;
    }

    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'vrs_cancel_banner';
        banner.innerHTML =
            '<span class="vrs-banner-text"></span>' +
            '<button type="button" class="vrs-banner-stop-btn"><i class="fa-solid fa-hand"></i><span class="vrs-banner-btn-label"></span></button>';
        const stopBtn = banner.querySelector('.vrs-banner-stop-btn');
        stopBtn?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            cancelPendingRetry(true);
            resetRetryCounters();
        });
        document.body.appendChild(banner);
    }

    const sec = Math.max(0, retryState.countdownRemainingSec);
    const textEl = banner.querySelector('.vrs-banner-text');
    const btnLabelEl = banner.querySelector('.vrs-banner-btn-label');
    if (textEl) {
        textEl.textContent = retryState.countdownLabel || '即将自动重试 Vertex 请求';
    }
    if (btnLabelEl) {
        btnLabelEl.textContent = sec > 0 ? `停止重刷 (${sec}s)` : '停止重刷';
    }
}

function renderFloatingPill() {
    const settings = getSettings();
    let pill = document.getElementById('vrs_floating_pill');

    if (!settings.showFloatingPill) {
        if (pill) pill.remove();
        return;
    }

    if (!pill) {
        pill = document.createElement('div');
        pill.id = 'vrs_floating_pill';
        pill.title = '点击切换下一个 Vertex 区域（可拖动位置）';
        pill.innerHTML = '<i class="fa-solid fa-globe vrs-pill-icon"></i><span class="vrs-pill-text"></span>';
        document.body.appendChild(pill);
        bindFloatingPillEvents(pill);
        applyPillSavedPosition(pill);
    }

    const isRetrying = Boolean(retryState.pendingTimer);
    const current = getCurrentRegion() || 'Vertex';
    const iconEl = pill.querySelector('.vrs-pill-icon');
    const textEl = pill.querySelector('.vrs-pill-text');
    if (iconEl) {
        iconEl.className = isRetrying ? 'fa-solid fa-hand vrs-pill-icon' : 'fa-solid fa-globe vrs-pill-icon';
    }
    if (textEl) {
        if (isRetrying) {
            const sec = Math.max(0, retryState.countdownRemainingSec);
            textEl.textContent = sec > 0 ? `取消 (${sec}s)` : '取消重刷';
        } else {
            textEl.textContent = current;
        }
    }
    pill.title = isRetrying
        ? '点击立即取消 Vertex 自动重试'
        : '点击切换下一个 Vertex 区域（可拖动位置）';
    pill.classList.toggle('vrs-retrying', isRetrying);
}

function refreshAllUi() {
    renderApiBar();
    renderExtMenu();
    renderFloatingPill();
}

/* ==========================================================================
   429 Detection, Auto-Retry & Auto-Failover
   ========================================================================== */

function resetRetryCounters() {
    retryState.retryCountInCurrentRegion = 0;
    retryState.regionsTriedInCycle = 0;
    retryState.triedFallbackRegions.clear();
    retryState.hasTriedPrimary = false;
}

function getPrimaryRegion(settings) {
    const custom = String(settings.primaryRegion || '').trim();
    if (custom && settings.regions.includes(custom)) {
        return custom;
    }
    return settings.regions[0] || '';
}

/**
 * 计算下一次 429 自动切换的目标区域
 * 返回 { region: string, isPrimaryProbe: boolean } 或 null（本轮所有区域均已尝试完毕）
 */
function pickNextFailoverRegion(currentRegion, settings) {
    const regions = settings.regions;
    if (regions.length <= 1) return null;

    if (settings.preferPrimaryRegion) {
        const primary = getPrimaryRegion(settings);
        const fallbacks = regions.filter((r) => r !== primary);

        if (primary && fallbacks.length > 0) {
            if (currentRegion === primary) {
                retryState.hasTriedPrimary = true;
                const nextFallback = fallbacks.find((r) => !retryState.triedFallbackRegions.has(r));
                if (!nextFallback) return null;
                return { region: nextFallback, isPrimaryProbe: false };
            }

            // 当前在备用区域（或列表外区域）遇到 429
            if (fallbacks.includes(currentRegion)) {
                retryState.triedFallbackRegions.add(currentRegion);
            }

            const hasRemainingFallback = fallbacks.some((r) => !retryState.triedFallbackRegions.has(r));
            // 还有未尝试的备用区，或者本轮还没试过主区域 -> 优先回切主区域试探
            if (hasRemainingFallback || !retryState.hasTriedPrimary) {
                return { region: primary, isPrimaryProbe: true };
            }
            return null;
        }
    }

    // 普通顺序轮询模式
    if (retryState.regionsTriedInCycle + 1 >= regions.length) {
        return null;
    }
    retryState.regionsTriedInCycle += 1;
    const idx = regions.indexOf(currentRegion);
    const nextRegion = idx === -1 ? regions[0] : regions[(idx + 1) % regions.length];
    return { region: nextRegion, isPrimaryProbe: false };
}

function cancelPendingRetry(notify = false) {
    let hadPending = false;
    if (retryState.pendingTimer) {
        clearTimeout(retryState.pendingTimer);
        retryState.pendingTimer = null;
        hadPending = true;
    }
    if (retryState.countdownInterval) {
        clearInterval(retryState.countdownInterval);
        retryState.countdownInterval = null;
    }
    retryState.countdownRemainingSec = 0;
    retryState.countdownLabel = '';
    renderCancelBanner();
    renderFloatingPill();

    if (hadPending && notify && window.toastr) {
        toastr.info('已取消 Vertex 429 自动重试', 'Vertex 切区', { timeOut: 1800 });
    }
}

function beginGenerationSession() {
    const ctx = getContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const lastMsg = chat.length > 0 ? chat[chat.length - 1] : null;

    generationSession.active = true;
    generationSession.startedAt = Date.now();
    generationSession.chatLengthAtStart = chat.length;
    generationSession.lastMsgIsUserAtStart = lastMsg ? Boolean(lastMsg.is_user) : true;
    generationSession.lastMsgTextAtStart = lastMsg ? String(lastMsg.mes || '').trim() : '';
    generationSession.lastSwipeIdAtStart = lastMsg && typeof lastMsg.swipe_id === 'number' ? lastMsg.swipe_id : 0;
    generationSession.streamCharCount = 0;
}

function endGenerationSession() {
    if (generationSession.active) {
        generationSession.active = false;
        generationSession.lastEndedAt = Date.now();
    }
}

function isWithinMainGenerationWindow() {
    if (generationSession.active) return true;
    if (generationSession.lastEndedAt && Date.now() - generationSession.lastEndedAt <= 3000) return true;
    return false;
}

/**
 * 已有正文保护：检测本次生成是否已经产出实质正文内容。
 * 只要已经吐出正文，就绝不允许自动重刷覆盖用户的回复。
 */
function hasSubstantialGeneratedOutput() {
    if (generationSession.streamCharCount >= PROTECT_MIN_CHARS) {
        return true;
    }

    const ctx = getContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const lastMsg = chat.length > 0 ? chat[chat.length - 1] : null;
    if (!lastMsg) return false;

    const currentText = String(lastMsg.mes || '').trim();

    // 情况 A：本次生成新增了一条非用户消息，且已有实质正文
    if (chat.length > generationSession.chatLengthAtStart && !lastMsg.is_user) {
        if (currentText.length >= PROTECT_MIN_CHARS) {
            return true;
        }
    }

    // 情况 B：在已有 AI 消息上重刷/Swipe，且新内容长度达到保护阈值且发生了实质变化
    if (!lastMsg.is_user && !generationSession.lastMsgIsUserAtStart) {
        const swipeChanged =
            typeof lastMsg.swipe_id === 'number' && lastMsg.swipe_id !== generationSession.lastSwipeIdAtStart;
        const textChanged = currentText !== generationSession.lastMsgTextAtStart;
        if ((swipeChanged || textChanged) && currentText.length >= PROTECT_MIN_CHARS) {
            return true;
        }
    }

    // 情况 C：兜底检查 DOM 中最后一条非用户消息的实时流式文本（兼容流式尚未写回 chat 数组时）
    const lastMesEl = document.querySelector('#chat .mes:last-of-type');
    if (lastMesEl && lastMesEl.getAttribute('is_user') === 'false') {
        const domText = String(lastMesEl.querySelector('.mes_text')?.textContent || '').trim();
        if (
            domText.length >= PROTECT_MIN_CHARS &&
            (chat.length > generationSession.chatLengthAtStart || domText !== generationSession.lastMsgTextAtStart)
        ) {
            return true;
        }
    }

    return false;
}

function scheduleRetry(delaySec, label, action) {
    cancelPendingRetry(false);
    retryState.countdownRemainingSec = delaySec;
    retryState.countdownLabel = label;

    retryState.countdownInterval = setInterval(() => {
        retryState.countdownRemainingSec = Math.max(0, retryState.countdownRemainingSec - 1);
        renderCancelBanner();
        renderFloatingPill();
    }, 1000);

    retryState.pendingTimer = setTimeout(() => {
        if (retryState.countdownInterval) {
            clearInterval(retryState.countdownInterval);
            retryState.countdownInterval = null;
        }
        retryState.pendingTimer = null;
        retryState.countdownRemainingSec = 0;
        retryState.countdownLabel = '';
        renderCancelBanner();
        renderFloatingPill();
        action();
    }, delaySec * 1000);

    renderCancelBanner();
    renderFloatingPill();
}

function isRateLimitText(text) {
    if (!text) return false;
    return RATE_LIMIT_PATTERNS.some((re) => re.test(text));
}

function isGenerationBusy() {
    const stopBtn = document.getElementById('mes_stop');
    if (!stopBtn) return false;
    const style = window.getComputedStyle(stopBtn);
    return style.display !== 'none' && style.visibility !== 'hidden';
}

function triggerRegenerate(attempt = 0) {
    // 真正触发重刷前的最后一道复检：若正文已生成出来，立刻刹车保护
    if (hasSubstantialGeneratedOutput()) {
        cancelPendingRetry(false);
        resetRetryCounters();
        if (window.toastr) {
            toastr.info('检测到本次已生成正文，已取消自动重刷以保护回复。', 'Vertex 正文保护', { timeOut: 3500 });
        }
        return;
    }

    // 等待酒馆结束上一轮报错清理，最多等待 5 秒
    if (isGenerationBusy() && attempt < 10) {
        retryState.pendingTimer = setTimeout(() => {
            retryState.pendingTimer = null;
            renderCancelBanner();
            renderFloatingPill();
            triggerRegenerate(attempt + 1);
        }, 500);
        return;
    }

    retryState.isAutoTriggering = true;
    try {
        const regenBtn = document.getElementById('option_regenerate');
        if (regenBtn) {
            regenBtn.click();
        } else {
            const ctx = getContext();
            if (ctx && typeof ctx.generate === 'function') {
                ctx.generate('regenerate');
            }
        }
    } finally {
        setTimeout(() => {
            retryState.isAutoTriggering = false;
        }, 1200);
    }
}

function handleVertex429({ source = 'fetch' } = {}) {
    const settings = getSettings();
    if (!settings.autoRetryEnabled) return;
    if (!isUsingVertexAi()) return;

    // 保险 3：如果是 toastr 兜底捕获，必须在主聊天生成窗口期内，防止后台插件（摘要/记忆等）误触发
    if (source === 'toastr' && !isWithinMainGenerationWindow()) {
        return;
    }

    // 防抖去重：同一次失败可能同时被 fetch 和 toastr 捕获
    const now = Date.now();
    if (now - retryState.last429HandledAt < 2500) return;
    retryState.last429HandledAt = now;

    // 如果已经在倒计时中，不重复调度
    if (retryState.pendingTimer) return;

    // 保险 1：已有正文保护，绝不覆盖已经写出来的回复
    if (hasSubstantialGeneratedOutput()) {
        resetRetryCounters();
        if (window.toastr) {
            toastr.warning(
                '检测到 429 报错，但本次已生成部分正文，为防止覆盖回复已跳过自动重刷。',
                'Vertex 正文保护',
                { timeOut: 4000 },
            );
        }
        return;
    }

    const currentRegion = getCurrentRegion() || settings.regions[0] || '';
    const delaySec = Math.max(1, Number(settings.retryDelaySec) || 3);
    const maxRetries = Math.max(0, Number(settings.maxRetriesPerRegion) || 0);

    // 情况 1：当前区域还可以继续重试
    if (retryState.retryCountInCurrentRegion < maxRetries) {
        retryState.retryCountInCurrentRegion += 1;
        const count = retryState.retryCountInCurrentRegion;

        if (window.toastr) {
            toastr.warning(
                `[${currentRegion}] 遇到 429，${delaySec} 秒后自动重试 (${count}/${maxRetries})...`,
                'Vertex 429 自动重试',
                { timeOut: delaySec * 1000 },
            );
        }

        scheduleRetry(delaySec, `[${currentRegion}] 429 重试 (${count}/${maxRetries})`, () => {
            triggerRegenerate();
        });
        return;
    }

    // 情况 2：当前区域重试次数已用完，判断是否自动切换下一个区域
    if (settings.autoSwitchRegion && settings.regions.length > 1) {
        const nextPick = pickNextFailoverRegion(currentRegion, settings);
        if (!nextPick) {
            resetRetryCounters();
            if (window.toastr) {
                toastr.error(
                    `所有配置区域 (${settings.regions.join(' / ')}) 均返回 429，已停止自动重试。`,
                    'Vertex 429 自动重试',
                    { timeOut: 4000 },
                );
            }
            return;
        }

        const prevRegion = currentRegion;
        retryState.retryCountInCurrentRegion = 0;

        applyRegion(nextPick.region, { silent: true, resetRetry: false });

        if (window.toastr) {
            const msg = nextPick.isPrimaryProbe
                ? `[${prevRegion}] 持续 429，优先回切主区域 [${nextPick.region}] 试探，${delaySec} 秒后重试...`
                : `[${prevRegion}] 持续 429，已切换至未用区域 [${nextPick.region}]，${delaySec} 秒后重试...`;
            toastr.info(msg, 'Vertex 自动切区', { timeOut: delaySec * 1000 });
        }

        const bannerLabel = nextPick.isPrimaryProbe
            ? `回切主区 [${nextPick.region}] 试探`
            : `切换至 [${nextPick.region}] 重试`;
        scheduleRetry(delaySec, bannerLabel, () => {
            triggerRegenerate();
        });
        return;
    }

    // 情况 3：未开启自动切区，或只配置了一个区域
    resetRetryCounters();
    if (window.toastr) {
        toastr.warning(
            `[${currentRegion}] 429 重试已达上限，请手动切换区域。`,
            'Vertex 429',
            { timeOut: 3500 },
        );
    }
}

function isQuietOrInternalRequest(init) {
    try {
        if (!init || typeof init.body !== 'string') return false;
        const parsed = JSON.parse(init.body);
        const reqType = String(parsed?.type || '').toLowerCase();
        if (reqType === 'quiet' || reqType === 'extension_internal' || reqType === 'impersonate') {
            return true;
        }
    } catch {
        // ignore non-JSON body
    }
    return false;
}

/**
 * 包装 window.fetch：仅在非 2xx 时只读检测主聊天生成接口是否为 429，不干扰正常流式响应
 */
function installFetchMonitor() {
    if (window.__vrsFetchPatched) return;
    window.__vrsFetchPatched = true;

    const originalFetch = window.fetch.bind(window);

    window.fetch = async function patchedFetch(resource, init) {
        const url = typeof resource === 'string' ? resource : resource?.url || '';
        const isGenerateEndpoint = url.includes('/api/backends/chat-completions/generate');
        const isBackgroundQuiet = isGenerateEndpoint && isQuietOrInternalRequest(init);

        const response = await originalFetch(resource, init);

        if (isGenerateEndpoint && !isBackgroundQuiet && isUsingVertexAi()) {
            if (response.status === 429) {
                handleVertex429({ source: 'fetch' });
            } else if (!response.ok) {
                // 部分情况下酒馆后端会把上游 429 包装成 500/502/503 返回
                response
                    .clone()
                    .text()
                    .then((bodyText) => {
                        if (isRateLimitText(bodyText)) {
                            handleVertex429({ source: 'fetch' });
                        }
                    })
                    .catch(() => {});
            } else {
                // HTTP 2xx，重置重试计数
                resetRetryCounters();
            }
        }

        return response;
    };
}

/**
 * 兜底监听 toastr.error：仅在主聊天生成窗口期内捕获流式传输报错 429
 */
function installToastrMonitor() {
    if (!window.toastr || window.__vrsToastrPatched) return;
    window.__vrsToastrPatched = true;

    const originalError = window.toastr.error.bind(window.toastr);
    window.toastr.error = function patchedToastrError(message, title, options) {
        try {
            const combined = `${title || ''} ${message || ''}`;
            if (isUsingVertexAi() && isRateLimitText(combined)) {
                handleVertex429({ source: 'toastr' });
            }
        } catch {
            // ignore
        }
        return originalError(message, title, options);
    };
}

/* ==========================================================================
   Settings Panel Binding & Event Listeners
   ========================================================================== */

function syncSettingsPanelValues() {
    const s = getSettings();
    const setVal = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.value = val;
    };
    const setChecked = (id, checked) => {
        const el = document.getElementById(id);
        if (el) el.checked = Boolean(checked);
    };

    setVal('vrs_regions_input', s.regions.join(', '));
    setChecked('vrs_show_api_bar', s.showApiBar);
    setChecked('vrs_show_ext_menu', s.showExtMenu);
    setChecked('vrs_show_floating_pill', s.showFloatingPill);
    setChecked('vrs_auto_retry_enabled', s.autoRetryEnabled);
    setChecked('vrs_auto_switch_region', s.autoSwitchRegion);
    setChecked('vrs_prefer_primary_region', s.preferPrimaryRegion);
    setVal('vrs_primary_region_input', s.primaryRegion || '');
    setVal('vrs_retry_delay_sec', s.retryDelaySec);
    setVal('vrs_max_retries_per_region', s.maxRetriesPerRegion);
    setChecked('vrs_paygo_sync_enabled', s.paygoSyncEnabled);
    setVal('vrs_flex_models_input', (s.flexModels || []).join(', '));
}

async function mountSettingsPanel() {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container || document.getElementById('vertex_region_switcher_settings')) return;

    const html = await fetch(`${BASE_URL}settings.html`).then((r) => r.text());
    container.insertAdjacentHTML('beforeend', html);

    syncSettingsPanelValues();

    const regionsInput = document.getElementById('vrs_regions_input');
    regionsInput?.addEventListener('change', () => {
        const s = getSettings();
        s.regions = parseRegionsText(regionsInput.value);
        regionsInput.value = s.regions.join(', ');
        saveSettings();
        refreshAllUi();
    });

    const bindCheckbox = (id, key) => {
        const el = document.getElementById(id);
        el?.addEventListener('change', () => {
            const s = getSettings();
            s[key] = el.checked;
            saveSettings();
            refreshAllUi();
        });
    };

    bindCheckbox('vrs_show_api_bar', 'showApiBar');
    bindCheckbox('vrs_show_ext_menu', 'showExtMenu');
    bindCheckbox('vrs_show_floating_pill', 'showFloatingPill');
    bindCheckbox('vrs_auto_retry_enabled', 'autoRetryEnabled');
    bindCheckbox('vrs_auto_switch_region', 'autoSwitchRegion');
    bindCheckbox('vrs_prefer_primary_region', 'preferPrimaryRegion');
    bindCheckbox('vrs_paygo_sync_enabled', 'paygoSyncEnabled');

    const primaryInput = document.getElementById('vrs_primary_region_input');
    primaryInput?.addEventListener('change', () => {
        const s = getSettings();
        s.primaryRegion = String(primaryInput.value || '').trim();
        primaryInput.value = s.primaryRegion;
        saveSettings();
    });

    const flexModelsInput = document.getElementById('vrs_flex_models_input');
    flexModelsInput?.addEventListener('change', () => {
        const s = getSettings();
        s.flexModels = parseFlexModelsText(flexModelsInput.value);
        flexModelsInput.value = s.flexModels.join(', ');
        saveSettings();
        syncPayGoTier({ silent: false });
    });

    const delayInput = document.getElementById('vrs_retry_delay_sec');
    delayInput?.addEventListener('change', () => {
        const s = getSettings();
        const val = Math.min(60, Math.max(1, parseInt(delayInput.value, 10) || DEFAULT_SETTINGS.retryDelaySec));
        s.retryDelaySec = val;
        delayInput.value = val;
        saveSettings();
    });

    const maxRetriesInput = document.getElementById('vrs_max_retries_per_region');
    maxRetriesInput?.addEventListener('change', () => {
        const s = getSettings();
        const parsed = parseInt(maxRetriesInput.value, 10);
        const val = Number.isNaN(parsed) ? DEFAULT_SETTINGS.maxRetriesPerRegion : Math.min(5, Math.max(0, parsed));
        s.maxRetriesPerRegion = val;
        maxRetriesInput.value = val;
        saveSettings();
    });

    const resetBtn = document.getElementById('vrs_reset_defaults_btn');
    resetBtn?.addEventListener('click', () => {
        const s = getSettings();
        Object.assign(s, {
            ...DEFAULT_SETTINGS,
            regions: [...DEFAULT_SETTINGS.regions],
            flexModels: [...DEFAULT_SETTINGS.flexModels],
        });
        saveSettings();
        syncSettingsPanelValues();
        refreshAllUi();
        syncPayGoTier({ silent: true });
        if (window.toastr) {
            toastr.info('已恢复默认设置', 'Vertex 切区');
        }
    });
}

function bindGlobalListeners() {
    // 监听手动修改 #vertexai_region 输入框或切换 Vertex 模型时，同步按钮高亮与 PayGo 层级
    document.addEventListener('input', (e) => {
        if (e.target && e.target.id === 'vertexai_region') {
            refreshAllUi();
        }
    });
    document.addEventListener('change', (e) => {
        if (!e.target) return;
        if (e.target.id === 'vertexai_region') {
            refreshAllUi();
            syncPayGoTier({ silent: false });
        } else if (e.target.id === 'model_vertexai_select') {
            syncPayGoTier({ silent: false });
        } else if (e.target.id === 'chat_completion_source') {
            setTimeout(() => syncPayGoTier({ silent: true }), 150);
        }
    });

    // ST-Vertex-PayGo 初始化就绪事件
    window.addEventListener('st-vertex-paygo:ready', () => {
        setTimeout(() => syncPayGoTier({ silent: true }), 200);
    });

    // 用户手动点击停止生成按钮 -> 立刻取消自动重试
    document.addEventListener(
        'click',
        (e) => {
            if (e.target && e.target.closest('#mes_stop')) {
                cancelPendingRetry(true);
                resetRetryCounters();
            }
            // 用户手动点击发送按钮 -> 如果不是自动重试触发，清空上次计数
            if (e.target && e.target.closest('#send_but') && !retryState.isAutoTriggering) {
                cancelPendingRetry(false);
                resetRetryCounters();
            }
        },
        true,
    );

    // 窗口大小变化（例如手机横竖屏切换）时保证悬浮胶囊不出界
    window.addEventListener('resize', () => {
        const pill = document.getElementById('vrs_floating_pill');
        if (pill) applyPillSavedPosition(pill);
    });

    // 订阅 SillyTavern 事件总线
    const ctx = getContext();
    if (ctx && ctx.eventSource && ctx.eventTypes) {
        const { eventSource, eventTypes } = ctx;

        if (eventTypes.APP_READY) {
            eventSource.on(eventTypes.APP_READY, () => {
                refreshAllUi();
            });
        }
        if (eventTypes.CHAT_CHANGED) {
            eventSource.on(eventTypes.CHAT_CHANGED, () => {
                endGenerationSession();
                cancelPendingRetry(false);
                resetRetryCounters();
            });
        }
        if (eventTypes.MESSAGE_RECEIVED) {
            eventSource.on(eventTypes.MESSAGE_RECEIVED, () => {
                endGenerationSession();
                cancelPendingRetry(false);
                resetRetryCounters();
            });
        }
        if (eventTypes.GENERATION_STARTED) {
            eventSource.on(eventTypes.GENERATION_STARTED, () => {
                beginGenerationSession();
                if (!retryState.isAutoTriggering) {
                    cancelPendingRetry(false);
                    resetRetryCounters();
                }
            });
        }
        if (eventTypes.STREAM_TOKEN_RECEIVED) {
            eventSource.on(eventTypes.STREAM_TOKEN_RECEIVED, (text) => {
                const len = String(text || '').trim().length;
                if (len > generationSession.streamCharCount) {
                    generationSession.streamCharCount = len;
                }
            });
        }
        if (eventTypes.GENERATION_ENDED) {
            eventSource.on(eventTypes.GENERATION_ENDED, () => {
                endGenerationSession();
            });
        }
        if (eventTypes.GENERATION_STOPPED) {
            eventSource.on(eventTypes.GENERATION_STOPPED, () => {
                endGenerationSession();
            });
        }
    }
}

async function init() {
    getSettings();
    installFetchMonitor();
    installToastrMonitor();
    await mountSettingsPanel();
    bindGlobalListeners();
    refreshAllUi();

    // 兜底：部分酒馆配置与 PayGo 控件在页面加载后异步填充
    setTimeout(() => {
        refreshAllUi();
        syncPayGoTier({ silent: true });
    }, 1500);
}

if (window.jQuery) {
    window.jQuery(() => {
        init().catch((err) => console.error(`[${MODULE_NAME}] init error:`, err));
    });
} else {
    document.addEventListener('DOMContentLoaded', () => {
        init().catch((err) => console.error(`[${MODULE_NAME}] init error:`, err));
    });
}
