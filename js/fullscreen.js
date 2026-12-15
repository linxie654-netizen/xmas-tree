/**
 * 全屏照片播放器。
 *
 * 用 Fullscreen API 把整个屏幕交给照片，隐藏浏览器地址栏/标签栏，
 * 照片按原始比例适配（不拉伸），带 Ken Burns 缓慢缩放 + 淡入淡出 + 光粒子过渡。
 *
 * 注意：浏览器安全限制，全屏必须由用户手势（点击）触发，无法用代码强制进入。
 * 所以播放按钮本身就是那个「用户手势」。
 */
import { CONFIG } from './config.js';

let overlay = null;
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

export function initFullscreenPlayer() {
    overlay = document.getElementById('fs-player');
    if (!overlay) return;

    imgA = overlay.querySelector('.fs-img-a');
    imgB = overlay.querySelector('.fs-img-b');
    captionEl = overlay.querySelector('.fs-caption');
    counterEl = overlay.querySelector('.fs-counter');

    // 点击画面：暂停 / 继续
    overlay.addEventListener('click', (e) => {
        if (e.target.closest('.fs-close') || e.target.closest('.fs-prev') || e.target.closest('.fs-next')) return;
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

    // ESC / 全屏退出时同步状态
    document.addEventListener('fullscreenchange', () => {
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
        }
    });
}

/**
 * 开始全屏播放。
 * @param {Array<{url:string, name:string}>} photos
 * @param {number} startIndex
 * @param {Function} onExit 退出时回调（用于恢复圣诞树）
 */
export async function startFullscreen(photos, startIndex = 0, onExit = null) {
    if (!overlay || !photos.length) return false;

    list = photos;
    index = Math.max(0, Math.min(photos.length - 1, startIndex));
    onExitCb = onExit;
    playing = true;

    overlay.classList.add('visible');
    document.body.classList.add('fs-playing');

    // 必须在用户手势的同一个调用栈里请求全屏
    try {
        if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
            await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
        }
    } catch (err) {
        // 用户拒绝 / 浏览器不支持：仍然显示覆盖层（至少铺满视口）
        console.warn('[tree] 全屏请求被拒绝，改用视口覆盖模式', err);
    }

    show(index, true);
    scheduleNext();
    return true;
}

export function stop(requestExit = true) {
    if (!playing) return;
    playing = false;
    clearTimeout(timer);
    timer = null;

    if (overlay) overlay.classList.remove('visible');
    document.body.classList.remove('fs-playing');

    if (requestExit && document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
    }

    if (onExitCb) {
        const cb = onExitCb;
        onExitCb = null;
        cb();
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
        if (captionEl) captionEl.dataset.state = 'paused';
        return false;
    }
    overlay.classList.remove('paused');
    if (captionEl) captionEl.dataset.state = 'playing';
    scheduleNext();
    return true;
}

function scheduleNext() {
    clearTimeout(timer);
    timer = setTimeout(() => {
        step(1);
    }, CONFIG.photos.fullscreen.dwellMs);
}

function step(dir) {
    if (!list.length) return;
    index = (index + dir + list.length) % list.length;
    show(index, false);
    scheduleNext();
}

/**
 * 切换显示到第 i 张。
 * 用 A/B 两个图层交替 + opacity 过渡，避免直接换 src 造成的白闪。
 */
function show(i, instant) {
    const item = list[i];
    if (!item) return;

    const incoming = activeIsA ? imgB : imgA;
    const outgoing = activeIsA ? imgA : imgB;

    incoming.style.transition = instant ? 'none' : `opacity ${CONFIG.photos.fullscreen.fadeMs}ms ease`;
    incoming.style.backgroundImage = `url("${item.url}")`;
    incoming.style.opacity = '0';

    // Ken Burns：每张随机一个起始缩放/位移，缓慢推进
    const kb = CONFIG.photos.fullscreen.kenBurns;
    const dirX = Math.random() < 0.5 ? 1 : -1;
    const dirY = Math.random() < 0.5 ? 1 : -1;
    incoming.style.transform = `scale(${1 + kb * 0.35}) translate(${dirX * 1.2}%, ${dirY * 1.2}%)`;

    // 强制回流后再改，保证过渡生效
    void incoming.offsetWidth;

    incoming.style.opacity = '1';
    incoming.style.transform = `scale(${1 + kb}) translate(${-dirX * 1.2}%, ${-dirY * 1.2}%)`;

    if (!instant) {
        outgoing.style.transition = `opacity ${CONFIG.photos.fullscreen.fadeMs}ms ease`;
        outgoing.style.opacity = '0';
    } else {
        outgoing.style.opacity = '0';
    }

    activeIsA = !activeIsA;

    if (captionEl) {
        captionEl.textContent = item.name || '';
        captionEl.dataset.state = 'playing';
    }
    if (counterEl) counterEl.textContent = `${i + 1} / ${list.length}`;

    // 切换时闪一下光粒子
    flashTransition();
}

/** 切换瞬间的柔光过渡。 */
function flashTransition() {
    const el = overlay.querySelector('.fs-flash');
    if (!el) return;
    el.style.transition = 'none';
    el.style.opacity = '0.55';
    void el.offsetWidth;
    el.style.transition = `opacity ${CONFIG.photos.fullscreen.fadeMs * 1.4}ms ease-out`;
    el.style.opacity = '0';
}
