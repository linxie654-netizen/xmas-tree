/**
 * 界面：加载遮罩、上传按钮、首次引导、保存图片、快捷键、状态条。
 */
import { STATE, CONFIG } from './config.js';
import { particleSystem } from './particle.js';
import { handleImageUpload } from './photos.js';
import { saveImage } from './capture.js';
import { isDemoMode } from './demo.js';

const SEEN_KEY = 'grand-luxury-tree:onboarded';
const CAM_KEY = 'grand-luxury-tree:cam-hidden';

let statusEl = null;
let debugEl = null;
let onboardingEl = null;
let camBtn = null;

export function initUI() {
    statusEl = document.getElementById('status-info');
    debugEl = document.getElementById('debug-info');
    onboardingEl = document.getElementById('onboarding');
    camBtn = document.getElementById('cam-btn');

    document.getElementById('file-input').addEventListener('change', handleImageUpload);
    document.getElementById('folder-input').addEventListener('change', handleImageUpload);
    document.getElementById('save-btn').addEventListener('click', onSave);
    document.getElementById('help-btn').addEventListener('click', () => toggleOnboarding(true));
    document.getElementById('onboarding-close').addEventListener('click', () => toggleOnboarding(false));
    camBtn.addEventListener('click', () => toggleCameraPreview());

    // 上次选择隐藏的，这次直接隐藏（摄像头照常识别，只是不显示画面）
    if (readFlag(CAM_KEY)) toggleCameraPreview(true);

    // 触摸设备（平板没有 T / S 键，也没有滚轮）的形态按钮
    document.getElementById('mode-tree').addEventListener('click', () => setMode('TREE'));
    document.getElementById('mode-scatter').addEventListener('click', () => setMode('SCATTER'));
    document.getElementById('mode-focus').addEventListener('click', () => setMode('FOCUS'));

    // 自动循环看图（顺序 / 随机）
    document.getElementById('auto-btn').addEventListener('click', () => toggleAuto());
    document.getElementById('order-btn').addEventListener('click', toggleOrder);

    window.addEventListener('keydown', onKeyDown);

    if (!isDemoMode() && !hasSeenOnboarding()) toggleOnboarding(true);
}

/* ---------- 摄像头预览显隐 ---------- */

/**
 * 只隐藏预览画面，不动 <video> 本身：手势识别还在照常跑（MediaPipe 读的是 video 元素）。
 */
function toggleCameraPreview(force) {
    const hidden = document.body.classList.toggle('cam-hidden', force === true ? true : undefined);
    if (camBtn) camBtn.textContent = hidden ? '显示摄像头' : '隐藏摄像头';
    try {
        localStorage.setItem(CAM_KEY, hidden ? '1' : '0');
    } catch {
        // 隐身模式写不了就算了
    }
    return hidden;
}

function readFlag(key) {
    try {
        return localStorage.getItem(key) === '1';
    } catch {
        return false;
    }
}

/* ---------- 首次引导 ---------- */

function hasSeenOnboarding() {
    // 隐私模式下 localStorage 会直接抛异常，读不到就当没看过，无伤大雅
    try {
        return localStorage.getItem(SEEN_KEY) === '1';
    } catch {
        return false;
    }
}

function toggleOnboarding(show) {
    if (!onboardingEl) return;
    onboardingEl.hidden = !show;

    if (show) return;
    try {
        localStorage.setItem(SEEN_KEY, '1');
    } catch {
        // 存不下就算了，下次再弹一遍也不是什么大问题
    }
}

/* ---------- 保存图片 ---------- */

async function onSave(e) {
    const btn = e.currentTarget;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving…';

    try {
        const ok = await saveImage();
        btn.textContent = ok ? 'Saved' : 'Failed';
    } catch (err) {
        console.error('[tree] 保存图片失败', err);
        btn.textContent = 'Failed';
    }

    setTimeout(() => {
        btn.textContent = label;
        btn.disabled = false;
    }, 1600);
}

/* ---------- 快捷键 ---------- */

function onKeyDown(e) {
    // 在输入框里打字时不触发快捷键
    if (e.target instanceof HTMLInputElement) return;
    // 放过一切组合键：Cmd/Ctrl+S 是「保存网页」，不该把树炸开；
    // Cmd+H 是 macOS 的隐藏窗口，Ctrl+D 是加书签，都不该被我们截胡。
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // 演示模式接管了形态切换，按键掺和进来只会打架
    if (isDemoMode()) return;

    if (e.key === 'Escape') {
        toggleOnboarding(false);
        return;
    }

    switch (e.key.toLowerCase()) {
        case 'h':
            // 隐藏全部 UI，方便截图 / 录屏当壁纸
            document.body.classList.toggle('ui-hidden-all');
            break;
        case 'd':
            // 手势调试数值默认藏起来，需要调阈值时按 D 打开
            document.body.classList.toggle('debug-visible');
            break;
        case 't':
            setMode('TREE');
            break;
        case 's':
            setMode('SCATTER');
            break;
        case 'c':
            // 隐藏 / 显示摄像头预览（识别照常）
            toggleCameraPreview();
            break;
        case 'a':
            // 自动循环看图
            toggleAuto();
            break;
    }
}

/* ---------- 形态切换 ---------- */

/**
 * 三种形态的统一入口：键盘 T/S、触摸按钮、手势捏合都走这里，
 * 免得「切走之后 focusTarget 没清干净」这类问题出现两份实现。
 */
export function setMode(mode) {
    if (mode === 'FOCUS') {
        const target = pickRandomPhoto();
        if (!target) {
            // 一张照片都没有时进 FOCUS 只会看到空星云，先在状态条上提示
            setStatus('先选几张照片，再点「看照片」');
            return;
        }
        STATE.focusTarget = target;
        STATE.mode = 'FOCUS';
        return;
    }

    // 手动切到「聚成树 / 散开」时自动播放让位，否则每 4 秒又被拽回 FOCUS
    if (AUTO.on) toggleAuto(false);

    STATE.mode = mode;
    STATE.focusTarget = null;
}

/* ---------- 自动播放（循环看图，不用捏手指） ---------- */

const AUTO = {
    on: false,
    timer: null,
    order: 'seq', // seq 顺序 | random 随机
    index: 0,
};

/**
 * 按文件名自然排序的照片列表。
 * 上传是多张并发加载的，完成先后是乱的 —— 顺序播放必须按文件名重排，
 * 「顺序」才对得上用户在相册/文件夹里看到的顺序。
 */
function photoList() {
    return particleSystem
        .filter((p) => p.type === 'PHOTO')
        .sort((a, b) =>
            String(a.mesh.userData.photoName || '').localeCompare(
                String(b.mesh.userData.photoName || ''),
                undefined,
                { numeric: true }
            )
        );
}

function focusPhoto(mesh) {
    STATE.focusTarget = mesh;
    STATE.mode = 'FOCUS';
}

function autoStep() {
    const list = photoList();
    if (!list.length) {
        setStatus('还没有照片 · 先点 SELECT FILES');
        toggleAuto(false);
        return;
    }

    if (AUTO.order === 'random') {
        let i = Math.floor(Math.random() * list.length);
        // 多于一张时避免连续两次抽到同一张，观感上才像"在轮播"
        if (list.length > 1 && list[i].mesh === STATE.focusTarget) i = (i + 1) % list.length;
        AUTO.index = i;
    } else {
        AUTO.index = (AUTO.index + 1) % list.length;
    }

    focusPhoto(list[AUTO.index].mesh);
    const label = AUTO.order === 'random' ? '随机' : '顺序';
    setStatus(`自动播放（${label}）${AUTO.index + 1}/${list.length} · 再点「停止播放」退出`);
}

/** 开关自动播放。 */
export function toggleAuto(force) {
    AUTO.on = typeof force === 'boolean' ? force : !AUTO.on;
    clearInterval(AUTO.timer);
    AUTO.timer = null;

    if (AUTO.on) {
        autoStep();
        AUTO.timer = setInterval(autoStep, CONFIG.photos.autoIntervalMs);
    }

    const btn = document.getElementById('auto-btn');
    if (btn) {
        btn.textContent = AUTO.on ? '停止播放' : '自动播放';
        btn.classList.toggle('active', AUTO.on);
    }
    if (!AUTO.on) setStatus('已停止自动播放');
    return AUTO.on;
}

/** 顺序 ⇄ 随机 切换；正在播放时立刻按新顺序走一张。 */
export function toggleOrder() {
    AUTO.order = AUTO.order === 'seq' ? 'random' : 'seq';
    const btn = document.getElementById('order-btn');
    if (btn) btn.textContent = AUTO.order === 'seq' ? '顺序播放' : '随机播放';
    if (AUTO.on) autoStep();
    else setStatus(`自动播放顺序：${AUTO.order === 'seq' ? '按文件名顺序' : '随机'}`);
    return AUTO.order;
}

function pickRandomPhoto() {
    const photos = particleSystem.filter((p) => p.type === 'PHOTO');
    return photos.length ? photos[Math.floor(Math.random() * photos.length)].mesh : null;
}

/* ---------- 状态显示 ---------- */

/** 面向用户的一行提示。 */
export function setStatus(text) {
    if (statusEl) statusEl.textContent = text;
}

/** 手势原始数值，只有按过 D 才可见。 */
export function setDebug(text) {
    if (debugEl) debugEl.textContent = text;
}

export function hideLoader() {
    const loader = document.getElementById('loader');
    if (!loader) return;
    loader.style.opacity = '0';
    setTimeout(() => loader.remove(), 800);
}
