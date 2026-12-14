/**
 * 界面：加载遮罩、上传按钮、首次引导、保存图片、快捷键、状态条。
 */
import { STATE } from './config.js';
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

    STATE.mode = mode;
    STATE.focusTarget = null;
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
