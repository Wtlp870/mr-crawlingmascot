// ============================================================================
// Mr Crawling Mascot — SillyTavern extension
// อ่าน state machine จาก animation.json ตรงๆ (ไม่ hardcode ชื่อท่าทาง) เพื่อขับเคลื่อน
// ตัวละครให้เดิน/ไต่กำแพง/ห้อยเพดาน/ตก/ลากด้วยเมาส์ ตามที่ไฟล์ต้นฉบับออกแบบไว้
// พร้อม regex ดึงคำพูดล่าสุดของ AI มาโชว์เป็น speech bubble + เล่นท่าทางตอบสนอง
// ============================================================================

const extensionName = "mr-crawlingmascot";
const extensionFolderPath = `scripts/extensions/third-party/${extensionName}`;
const ROOT = `/${extensionFolderPath}`;

const SPRITE_COUNT = 18;
const TICK_MS = 40; // ~25 ticks/วินาที (มาตรฐานสไตล์ Shimeji)

const defaultSettings = {
    enabled: true,
    sizePx: 160,
    bubbleSeconds: 6,
    reactOnAI: true,
};

let settings = { ...defaultSettings };

// ---- SillyTavern bindings (โหลดแบบ dynamic import กันพัง ถ้า path เปลี่ยนจะ fallback) ----
let extension_settings = null;
let saveSettingsDebounced = null;
let getContextFn = null;
let eventSourceRef = null;
let event_types_ref = null;

async function initSTBindings() {
    try {
        const extMod = await import('../../../extensions.js');
        extension_settings = extMod.extension_settings;
        getContextFn = extMod.getContext;
    } catch (e) {
        console.warn('[MrCrawling] import extensions.js ไม่สำเร็จ จะใช้ localStorage แทนสำหรับตั้งค่า', e);
    }
    try {
        const scriptMod = await import('../../../../script.js');
        saveSettingsDebounced = scriptMod.saveSettingsDebounced;
        eventSourceRef = scriptMod.eventSource;
        event_types_ref = scriptMod.event_types;
    } catch (e) {
        console.warn('[MrCrawling] import script.js ไม่สำเร็จ จะใช้ MutationObserver แทนสำหรับดักข้อความแชท', e);
    }
}

function loadSettings() {
    if (extension_settings) {
        if (!extension_settings[extensionName]) {
            extension_settings[extensionName] = { ...defaultSettings };
        }
        settings = Object.assign({}, defaultSettings, extension_settings[extensionName]);
        extension_settings[extensionName] = settings;
    } else {
        try {
            const raw = localStorage.getItem('mrcrawling_settings');
            settings = Object.assign({}, defaultSettings, raw ? JSON.parse(raw) : {});
        } catch (e) {
            settings = { ...defaultSettings };
        }
    }
}

function persistSettings() {
    if (extension_settings) {
        extension_settings[extensionName] = settings;
        if (saveSettingsDebounced) saveSettingsDebounced();
    } else {
        try {
            localStorage.setItem('mrcrawling_settings', JSON.stringify(settings));
        } catch (e) { /* ignore */ }
    }
}

// ---- Sprite / animation data ----
let animData = null;
let animByKey = {};

function spriteUrl(index) {
    const idx = String(index).padStart(4, '0');
    return `${ROOT}/sprites/${idx}.webp`;
}

function preloadSprites() {
    for (let i = 0; i < SPRITE_COUNT; i++) {
        const img = new Image();
        img.src = spriteUrl(i);
    }
}

async function loadAnimationData() {
    const res = await fetch(`${ROOT}/animation.json`);
    animData = await res.json();
    animByKey = {};
    for (const a of animData.animations) {
        animByKey[a.key] = a;
    }
}

// ---- Engine state (ตำแหน่ง/ท่าทางปัจจุบันของตัวละคร) ----
const state = {
    x: 100,
    y: 100,
    facing: 'RIGHT',
    animKey: null,
    frameIndex: 0,
    frameTicksLeft: 0,
    animTicksElapsed: 0,
    animBreakAt: null,
    dragging: false,
    dragOffsetX: 0,
    dragOffsetY: 0,
};

function getViewport() {
    return { w: window.innerWidth, h: window.innerHeight };
}
function getSize() {
    return settings.sizePx;
}

function pickWeighted(choices) {
    const total = choices.reduce((s, c) => s + (c.weight || 1), 0);
    let r = Math.random() * total;
    for (const c of choices) {
        r -= (c.weight || 1);
        if (r <= 0) return c;
    }
    return choices[choices.length - 1];
}

function setAnimation(key, facingOverride) {
    const anim = animByKey[key];
    if (!anim) {
        console.warn('[MrCrawling] ไม่พบท่าทาง:', key);
        return;
    }
    state.animKey = key;
    state.frameIndex = 0;
    state.frameTicksLeft = (anim.frames[0] && anim.frames[0].durationTicks) || 1;
    state.animTicksElapsed = 0;

    if (facingOverride === 'RANDOM') {
        state.facing = Math.random() < 0.5 ? 'LEFT' : 'RIGHT';
    } else if (facingOverride === 'LEFT' || facingOverride === 'RIGHT') {
        state.facing = facingOverride;
    } else if (anim.direction === 'LEFT' || anim.direction === 'RIGHT') {
        state.facing = anim.direction;
    }

    if (anim.loop === 'LOOP' && anim.auto && anim.auto.maxDurationTicks) {
        const { minTicks, maxTicks } = anim.auto.maxDurationTicks;
        state.animBreakAt = minTicks + Math.random() * (maxTicks - minTicks);
    } else {
        state.animBreakAt = null;
    }
}

function applyTransition(choice) {
    setAnimation(choice.to, choice.setFacing);
}

function tryAutoTransition(anim) {
    if (anim.auto && anim.auto.onFinish && anim.auto.onFinish.length) {
        applyTransition(pickWeighted(anim.auto.onFinish));
        return true;
    }
    return false;
}

function moveByFrame(frame) {
    state.x += frame.dx || 0;
    state.y += frame.dy || 0;
}

function fireBorder(borderTransitions, when) {
    if (!borderTransitions) return;
    const entry = borderTransitions.find(b => b.when === when);
    if (entry && entry.choices && entry.choices.length) {
        applyTransition(pickWeighted(entry.choices));
    }
}

function checkBorders(anim) {
    const { w, h } = getViewport();
    const size = getSize();
    const floorY = h - size;
    const rightX = w - size;

    switch (anim.type) {
        case 'GROUND':
            if (state.x <= 0) {
                state.x = 0;
                fireBorder(anim.borderTransitions, 'LEFT');
            } else if (state.x >= rightX) {
                state.x = rightX;
                fireBorder(anim.borderTransitions, 'RIGHT');
            }
            state.y = floorY;
            break;
        case 'WALL':
            if (state.y <= 0) {
                state.y = 0;
                fireBorder(anim.borderTransitions, 'TOP');
            }
            state.x = state.facing === 'LEFT' ? 0 : rightX;
            break;
        case 'CEILING':
            if (state.x <= 0) {
                state.x = 0;
                fireBorder(anim.borderTransitions, 'LEFT');
            } else if (state.x >= rightX) {
                state.x = rightX;
                fireBorder(anim.borderTransitions, 'RIGHT');
            }
            state.y = 0;
            break;
        case 'AIR':
            if (state.y >= floorY) {
                state.y = floorY;
                fireBorder(anim.borderTransitions, 'BOTTOM');
            }
            break;
    }
}

function tick() {
    if (!settings.enabled || !state.animKey || state.dragging) return;
    const anim = animByKey[state.animKey];
    if (!anim) return;

    state.animTicksElapsed += 1;
    state.frameTicksLeft -= 1;

    let moved = false;
    if (state.frameTicksLeft <= 0) {
        state.frameIndex += 1;
        if (state.frameIndex >= anim.frames.length) {
            if (anim.loop === 'LOOP') {
                state.frameIndex = 0;
            } else {
                if (!tryAutoTransition(anim)) setAnimation(animData.default_animation);
                renderFrame();
                return;
            }
        }
        const frame = anim.frames[state.frameIndex];
        state.frameTicksLeft = frame.durationTicks || 1;
        moveByFrame(frame);
        moved = true;
    }

    if (anim.loop === 'LOOP' && state.animBreakAt !== null && state.animTicksElapsed >= state.animBreakAt) {
        tryAutoTransition(anim);
    } else if (moved) {
        checkBorders(anim);
    }

    renderFrame();
}

function renderFrame() {
    const el = document.getElementById('mrcrawling-sprite');
    if (!el) return;
    const anim = animByKey[state.animKey];
    if (!anim) return;
    const frame = anim.frames[state.frameIndex] || anim.frames[0];
    const size = getSize();
    el.style.width = size + 'px';
    el.style.height = size + 'px';
    el.style.left = state.x + 'px';
    el.style.top = state.y + 'px';
    el.style.backgroundImage = `url("${spriteUrl(frame.sprite)}")`;
    el.style.transform = state.facing === 'LEFT' ? 'scaleX(-1)' : 'scaleX(1)';
    positionBubble();
}

// ---- ลาก (drag) / แตะ (tap) ----
let pointerDownPos = null;
let dragStarted = false;
const DRAG_THRESHOLD = 6; // px ก่อนถือว่าเป็นการ "ลาก" ไม่ใช่ "คลิก"

function onPointerDown(e) {
    if (!settings.enabled) return;
    const point = e.touches ? e.touches[0] : e;
    pointerDownPos = { x: point.clientX, y: point.clientY };
    dragStarted = false;
    const el = document.getElementById('mrcrawling-sprite');
    const rect = el.getBoundingClientRect();
    state.dragOffsetX = point.clientX - rect.left;
    state.dragOffsetY = point.clientY - rect.top;

    document.addEventListener('mousemove', onPointerMove);
    document.addEventListener('touchmove', onPointerMove, { passive: false });
    document.addEventListener('mouseup', onPointerUp);
    document.addEventListener('touchend', onPointerUp);
    e.preventDefault();
}

function onPointerMove(e) {
    if (!pointerDownPos) return;
    const point = e.touches ? e.touches[0] : e;
    const dist = Math.hypot(point.clientX - pointerDownPos.x, point.clientY - pointerDownPos.y);

    if (!dragStarted && dist > DRAG_THRESHOLD) {
        dragStarted = true;
        state.dragging = true;
        const el = document.getElementById('mrcrawling-sprite');
        if (el) el.classList.add('mrcrawling-dragging');
        const dragStartEvt = (animData.events || []).find(ev => ev.event === 'DRAG_START');
        if (dragStartEvt && dragStartEvt.choices && dragStartEvt.choices.length) {
            const choice = pickWeighted(dragStartEvt.choices);
            setAnimation(choice.to, choice.setFacing || dragStartEvt.setFacing);
        }
    }

    if (dragStarted) {
        const { w, h } = getViewport();
        const size = getSize();
        state.x = Math.max(-size * 0.3, Math.min(w - size * 0.7, point.clientX - state.dragOffsetX));
        state.y = Math.max(-size * 0.3, Math.min(h - size * 0.7, point.clientY - state.dragOffsetY));
        renderFrame();
        if (e.cancelable) e.preventDefault();
    }
}

function onPointerUp() {
    document.removeEventListener('mousemove', onPointerMove);
    document.removeEventListener('touchmove', onPointerMove);
    document.removeEventListener('mouseup', onPointerUp);
    document.removeEventListener('touchend', onPointerUp);

    if (dragStarted) {
        state.dragging = false;
        const el = document.getElementById('mrcrawling-sprite');
        if (el) el.classList.remove('mrcrawling-dragging');
        resolveDragEnd();
    } else if (pointerDownPos) {
        onClickCharacter();
    }
    pointerDownPos = null;
    dragStarted = false;
}

function resolveDragEnd() {
    const dragAnim = Object.values(animByKey).find(a => a.eventTransitions && a.eventTransitions.length);
    const transitions = dragAnim ? dragAnim.eventTransitions : null;
    if (!transitions) {
        setAnimation(animData.default_animation);
        return;
    }

    const { w, h } = getViewport();
    const size = getSize();
    const EDGE = Math.max(24, size * 0.25);
    let when = null;
    if (state.x <= EDGE) when = 'LEFT';
    else if (state.x >= (w - size - EDGE)) when = 'RIGHT';
    else if (state.y <= EDGE) when = 'TOP';

    let entry = null;
    if (when) {
        entry = transitions.find(t => t.event === 'DRAG_END' && t.when === when && (!t.facing || t.facing === state.facing))
            || transitions.find(t => t.event === 'DRAG_END' && t.when === when);
    }
    if (!entry) {
        entry = transitions.find(t => t.event === 'DRAG_END' && !t.when);
    }

    if (entry && entry.choices && entry.choices.length) {
        applyTransition(pickWeighted(entry.choices));
    } else {
        setAnimation(animData.default_animation);
    }
}

function onClickCharacter() {
    const anim = animByKey[state.animKey];
    if (!anim) return;
    const events = animData.events || [];

    let evt = events.find(e => e.event === 'TAP' && e.from === state.animKey);
    if (!evt) {
        evt = events.find(e => e.event === 'TAP' && !e.from && e.allowedTypes && e.allowedTypes.includes(anim.type)
            && (anim.level || 1) >= (e.minLevel || 1) && (anim.level || 1) <= (e.maxLevel || 999));
    }
    if (evt && evt.choices && evt.choices.length) {
        applyTransition(pickWeighted(evt.choices));
    }
}

// ---- Speech bubble: regex ดึงคำพูดล่าสุดของ AI ----
let bubbleTimeout = null;

function extractSpeech(raw) {
    if (!raw) return '';
    let text = raw;
    const quotes = text.match(/"([^"]+)"/g);
    if (quotes && quotes.length) {
        text = quotes.map(q => q.replace(/"/g, '')).join(' ');
    } else {
        text = text.replace(/\*[^*]*\*/g, ' '); // ตัดข้อความบรรยาย *action* ออก
    }
    text = text.replace(/[*_`#>~]/g, ''); // ตัด markdown ที่เหลือ
    text = text.replace(/\s+/g, ' ').trim();
    if (text.length > 160) text = text.slice(0, 157) + '...';
    return text;
}

function showBubble(text) {
    const bubble = document.getElementById('mrcrawling-bubble');
    if (!bubble || !text) return;
    bubble.textContent = text;
    positionBubble();
    bubble.classList.add('mrcrawling-bubble-visible');
    clearTimeout(bubbleTimeout);
    bubbleTimeout = setTimeout(() => {
        bubble.classList.remove('mrcrawling-bubble-visible');
    }, Math.max(2, settings.bubbleSeconds) * 1000);
}

function positionBubble() {
    const bubble = document.getElementById('mrcrawling-bubble');
    if (!bubble) return;
    const size = getSize();
    bubble.style.left = Math.max(4, state.x + size * 0.1) + 'px';
    bubble.style.bottom = (window.innerHeight - state.y + 8) + 'px';
    bubble.style.top = 'auto';
}

function pickReactionAnimKey() {
    const motionKeys = Object.keys(animByKey).filter(k => /^motion_/.test(k));
    if (motionKeys.length) return motionKeys[Math.floor(Math.random() * motionKeys.length)];
    const oneshotGround = Object.values(animByKey).filter(a => a.type === 'GROUND' && a.loop === 'ONESHOT');
    if (oneshotGround.length) return oneshotGround[Math.floor(Math.random() * oneshotGround.length)].key;
    return animData.default_animation;
}

function reactToMessage(rawText) {
    if (!settings.enabled || !settings.reactOnAI) return;
    const speech = extractSpeech(rawText);
    if (speech) showBubble(speech);

    // เล่นท่าตอบสนองเฉพาะตอนอยู่บนพื้น เพื่อไม่ไปขัดจังหวะตอนกำลังไต่/ตก/ถูกลากอยู่
    const anim = animByKey[state.animKey];
    if (anim && anim.type === 'GROUND' && !state.dragging) {
        setAnimation(pickReactionAnimKey());
    }
}

// ---- ผูก event ข้อความแชทของ SillyTavern ----
function bindChatEvents() {
    if (!eventSourceRef || !event_types_ref) return false;
    const evtName = event_types_ref.CHARACTER_MESSAGE_RENDERED || event_types_ref.MESSAGE_RECEIVED;
    if (!evtName) return false;

    eventSourceRef.on(evtName, async (arg) => {
        try {
            const ctx = getContextFn ? getContextFn() : null;
            let text = null;
            if (ctx && ctx.chat && ctx.chat.length) {
                if (typeof arg === 'number' && ctx.chat[arg]) {
                    text = ctx.chat[arg].mes;
                } else {
                    text = ctx.chat[ctx.chat.length - 1].mes;
                }
            }
            if (text) reactToMessage(text);
        } catch (err) {
            console.warn('[MrCrawling] อ่านข้อความล่าสุดจาก event ไม่สำเร็จ', err);
        }
    });
    console.log('[MrCrawling] ผูก event แชทของ SillyTavern สำเร็จ:', evtName);
    return true;
}

function bindFallbackObserver() {
    const chat = document.getElementById('chat');
    if (!chat) {
        setTimeout(bindFallbackObserver, 2000);
        return;
    }
    const observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
            for (const node of m.addedNodes) {
                if (node.nodeType === 1 && node.classList && node.classList.contains('mes') && node.getAttribute('is_user') !== 'true') {
                    const mesText = node.querySelector('.mes_text');
                    if (mesText) reactToMessage(mesText.textContent);
                }
            }
        }
    });
    observer.observe(chat, { childList: true });
    console.log('[MrCrawling] ใช้ MutationObserver เฝ้าดูข้อความแชท (fallback)');
}

// ---- DOM setup ----
function buildDOM() {
    if (document.getElementById('mrcrawling-layer')) return;
    const layer = document.createElement('div');
    layer.id = 'mrcrawling-layer';

    const sprite = document.createElement('div');
    sprite.id = 'mrcrawling-sprite';
    sprite.title = 'Mr Crawling';

    const bubble = document.createElement('div');
    bubble.id = 'mrcrawling-bubble';

    layer.appendChild(sprite);
    layer.appendChild(bubble);
    document.body.appendChild(layer);

    sprite.addEventListener('mousedown', onPointerDown);
    sprite.addEventListener('touchstart', onPointerDown, { passive: false });

    applyEnabledVisibility();
}

function applyEnabledVisibility() {
    const layer = document.getElementById('mrcrawling-layer');
    if (layer) layer.style.display = settings.enabled ? 'block' : 'none';
}

function spawnInitial() {
    const { w } = getViewport();
    const size = getSize();
    state.x = Math.random() * Math.max(0, w - size);
    state.y = 20;
    const candidates = (animData.initial_candidates && animData.initial_candidates.length)
        ? animData.initial_candidates
        : [animData.default_animation];
    const key = candidates[Math.floor(Math.random() * candidates.length)];
    setAnimation(key, 'RANDOM');
    renderFrame();
}

// ---- Settings panel ในเมนู Extensions ของ ST ----
async function buildSettingsUI() {
    try {
        const res = await fetch(`${ROOT}/settings.html`);
        const html = await res.text();
        const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!container) {
            console.warn('[MrCrawling] ไม่พบ container ของหน้าตั้งค่า extension');
            return;
        }
        const wrapper = document.createElement('div');
        wrapper.innerHTML = html;
        container.appendChild(wrapper);

        const chkEnabled = document.getElementById('mrcrawling_enabled');
        const rangeSize = document.getElementById('mrcrawling_size');
        const rangeSizeVal = document.getElementById('mrcrawling_size_value');
        const rangeBubble = document.getElementById('mrcrawling_bubble_seconds');
        const rangeBubbleVal = document.getElementById('mrcrawling_bubble_seconds_value');
        const chkReact = document.getElementById('mrcrawling_react_on_ai');

        chkEnabled.checked = settings.enabled;
        rangeSize.value = settings.sizePx;
        rangeSizeVal.textContent = settings.sizePx + 'px';
        rangeBubble.value = settings.bubbleSeconds;
        rangeBubbleVal.textContent = settings.bubbleSeconds + 's';
        chkReact.checked = settings.reactOnAI;

        chkEnabled.addEventListener('change', () => {
            settings.enabled = chkEnabled.checked;
            applyEnabledVisibility();
            persistSettings();
        });
        rangeSize.addEventListener('input', () => {
            settings.sizePx = parseInt(rangeSize.value, 10);
            rangeSizeVal.textContent = settings.sizePx + 'px';
            renderFrame();
            persistSettings();
        });
        rangeBubble.addEventListener('input', () => {
            settings.bubbleSeconds = parseInt(rangeBubble.value, 10);
            rangeBubbleVal.textContent = settings.bubbleSeconds + 's';
            persistSettings();
        });
        chkReact.addEventListener('change', () => {
            settings.reactOnAI = chkReact.checked;
            persistSettings();
        });
    } catch (err) {
        console.warn('[MrCrawling] โหลด settings.html ไม่สำเร็จ', err);
    }
}

// ---- Init ----
async function init() {
    try {
        await initSTBindings();
        loadSettings();
        await loadAnimationData();
        preloadSprites();
        buildDOM();
        await buildSettingsUI();

        const bound = bindChatEvents();
        if (!bound) bindFallbackObserver();

        spawnInitial();
        setInterval(tick, TICK_MS);
        console.log('[MrCrawling] โหลดสำเร็จ พร้อมทำงานที่', ROOT);
    } catch (err) {
        console.error(
            `[MrCrawling] โหลด extension ไม่สำเร็จ — เช็คว่าชื่อโฟลเดอร์จริงใน third-party/ ตรงกับ "${extensionName}" หรือไม่ (path ที่พยายามโหลด: ${ROOT})`,
            err
        );
    }
}

if (typeof jQuery !== 'undefined') {
    jQuery(async () => {
        init();
    });
} else {
    document.addEventListener('DOMContentLoaded', init);
}
