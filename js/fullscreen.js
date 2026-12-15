/**
 * 沉浸式全屏照片播放器。
 *
 * 设计目标：像数字相框 / 影院放映，而不是「看电视剧」：
 *  - 真全屏（Fullscreen API），地址栏、标签栏、任务栏全部消失
 *  - 鼠标指针自动隐藏（静止 1.5 秒后消失）
 *  - 控件自动隐藏（静止 2.5 秒后淡出，动一下鼠标才出现）
 *  - 照片按比例铺满（cover 裁切，不留黑边），或按需 contain
 *  - 缓慢 Ken Burns 推拉，淡入淡出
 *  - ESC 退出
 */
import { CONFIG } from './config.js';

let overlay = null;
let stageEl = null;
let imgA = null;
let imgB = null;
let captionEl = null;
let counterEl = null;
let activeIsA = true;

let playing = false;
let list = [];
let index = 0;
let timer = null;
let onExitCb = null;

/* 控件自动隐藏 */
let idleTimer = null;
let cursorTimer = null;
let controlsHidden = false;

const IDLE_HIDE_MS = 2400;    // 控件多久后淡出
const CURSOR_HIDE_MS = 1500;  // 鼠标多久后消失

export function initFullscreenPlayer() {
    overlay = document.getElementById('fs-player');
    if (!overlay) return;

    stageEl = overlay.querySelector('.fs-stage');
    imgA = overlay.querySelector('.fs-img-a');
    imgB = overlay.querySelector('.fs-img-b');
    captionEl = overlay.querySelector('.fs-caption');
    counterEl = overlay.querySelector('.fs-counter');

    // 点击画面：暂停 / 继续
    overlay.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        togglePause();
    });

    overlay.querySelector('.fs-close').addEventListener('click', (e) => {
        e.stopPropagation();
        stop();
    });
    overlay.querySelector('.fs-prev').addEventListener('click', (e) => {
        e.stopPropagation();
        step(-1);
    });
    overlay.querySelector('.fs-next').addEventListener('click', (e) => {
        e.stopPropagation();
        step(1);
    });

    // 鼠标/触摸活动 → 显示控件并重置计时
    overlay.addEventListener('mousemove', wake);
    overlay.addEventListener('pointerdown', wake);
    overlay.addEventListener('touchstart', wake, { passive: true });

    // 全屏状态同步
    document.addEventListener('fullscreenchange', () => {
        /**
         * 用户按 ESC 或浏览器自己退出全屏时，fullscreenElement 变 null。
         * 这里必须真正结束播放（含隐藏覆盖层），否则会留下一个
         * 全屏黑底但已不在全屏状态的「假全屏」。
         */
        if (!document.fullscreenElement && playing) stop(false);
    });

    document.addEventListener('keydown', (e) => {
        if (!playing) return;
        if (e.key === 'Escape') stop();
        else if (e.key === 'ArrowLeft') step(-1);
        else if (e.key === 'ArrowRight') step(1);
        else if (e.key === ' ') {
            e.preventDefault();
            togglePause();
        } else {
            wake();
        }
    });
}

/* ---------------- 控件 / 光标自动隐藏 ---------------- */

function wake() {
    if (!playing || !overlay) return;

    // 无条件清除：不要用 if 判断，否则状态会和 class 不同步
    controlsHidden = false;
    overlay.classList.remove('controls-hidden');
    overlay.classList.remove('cursor-hidden');

    clearTimeout(idleTimer);
    clearTimeout(cursorTimer);

    // 鼠标静止 1.5 秒 → 隐藏指针
    cursorTimer = setTimeout(() => {
        if (playing && overlay) overlay.classList.add('cursor-hidden');
    }, CURSOR_HIDE_MS);

    // 控件静止 2.4 秒 → 淡出
    idleTimer = setTimeout(() => {
        if (!playing || !overlay) return;
        controlsHidden = true;
        overlay.classList.add('controls-hidden');
    }, IDLE_HIDE_MS);
}

function stopIdleTimers() {
    clearTimeout(idleTimer);
    clearTimeout(cursorTimer);
    idleTimer = null;
    cursorTimer = null;
    controlsHidden = false;
    if (overlay) {
        overlay.classList.remove('controls-hidden', 'cursor-hidden');
    }
}

/* ---------------- 播放控制 ---------------- */

/**
 * 开始全屏播放。
 * @param {Array<{url:string, name:string}>} photos
 * @param {number} startIndex
 * @param {Function} onExit
 */
export async function startFullscreen(photos, startIndex = 0, onExit = null) {
    if (!overlay || !photos.length) return false;

    list = photos;
    index = Math.max(0, Math.min(photos.length - 1, startIndex));
    onExitCb = onExit;
    playing = true;

    overlay.classList.add('visible');
    document.body.classList.add('fs-playing');

    // 必须在用户手势的同一调用栈里请求全屏
    try {
        if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
            await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
        }
    } catch (err) {
        console.warn('[tree] 全屏请求被拒绝，改用视口覆盖模式', err);
    }

    // 尝试锁定横屏（手机上体验更好），失败忽略
    try {
        if (screen.orientation?.lock) await screen.orientation.lock('landscape').catch(() => {});
    } catch {
        /* 忽略 */
    }

    show(index, true);
    scheduleNext();
    wake();
    return true;
}

export function stop(requestExit = true) {
    // 注意：不用 `if (!playing) return`，因为 fullscreenchange 可能在
    // playing 已被置 false 之后才触发，那样覆盖层就永远关不掉。
    const wasPlaying = playing;
    playing = false;

    clearTimeout(timer);
    timer = null;
    stopIdleTimers();

    if (overlay) overlay.classList.remove('visible', 'paused');
    document.body.classList.remove('fs-playing');

    // 恢复光标
    document.body.style.cursor = '';

    if (requestExit && document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
    }

    try {
        if (screen.orientation?.unlock) screen.orientation.unlock();
    } catch {
        /* 忽略 */
    }

    if (onExitCb) {
        const cb = onExitCb;
        onExitCb = null;
        if (wasPlaying) cb();
    }
}

export function isPlaying() {
    return playing;
}

export function togglePause() {
    if (!playing) return false;
    if (timer) {
        clearTimeout(timer);
        timer = null;
        overlay.classList.add('paused');
        return false;
    }
    overlay.classList.remove('paused');
    scheduleNext();
    wake();
    return true;
}

function scheduleNext() {
    clearTimeout(timer);
    timer = setTimeout(() => step(1), CONFIG.photos.fullscreen.dwellMs);
}

function step(dir) {
    if (!list.length) return;
    index = (index + dir + list.length) % list.length;
    show(index, false);
    scheduleNext();
    wake();
}

/**
 * 切换到第 i 张。
 * A/B 双图层交替 + opacity 过渡，避免换图白闪。
 */
function show(i, instant) {
    const item = list[i];
    if (!item) return;

    const incoming = activeIsA ? imgB : imgA;
    const outgoing = activeIsA ? imgA : imgB;

    incoming.style.transition = instant ? 'none' : `opacity ${CONFIG.photos.fullscreen.fadeMs}ms ease`;
    incoming.style.backgroundImage = `url("${item.url}")`;
    incoming.style.opacity = '0';

    // Ken Burns：缓慢推拉 + 轻微平移
    const kb = CONFIG.photos.fullscreen.kenBurns;
    const dirX = Math.random() < 0.5 ? 1 : -1;
    const dirY = Math.random() < 0.5 ? 1 : -1;
    incoming.style.transform = `scale(${1 + kb * 0.3}) translate(${dirX * 1.1}%, ${dirY * 1.1}%)`;

    void incoming.offsetWidth;

    incoming.style.opacity = '1';
    incoming.style.transform = `scale(${1 + kb}) translate(${-dirX * 1.1}%, ${-dirY * 1.1}%)`;

    outgoing.style.transition = instant ? 'none' : `opacity ${CONFIG.photos.fullscreen.fadeMs}ms ease`;
    outgoing.style.opacity = '0';

    activeIsA = !activeIsA;

    if (captionEl) captionEl.textContent = item.name || '';
    if (counterEl) counterEl.textContent = `${i + 1} / ${list.length}`;

    flashTransition();
}

function flashTransition() {
    const el = overlay.querySelector('.fs-flash');
    if (!el) return;
    el.style.transition = 'none';
    el.style.opacity = '0.45';
    void el.offsetWidth;
    el.style.transition = `opacity ${CONFIG.photos.fullscreen.fadeMs * 1.3}ms ease-out`;
    el.style.opacity = '0';
}
