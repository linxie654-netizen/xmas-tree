/**
 * 入口：搭场景 → 起渲染循环 → 等用户点「开始」再开音乐和摄像头。
 *
 * 渲染管线（每帧，全部在一个 rAF 里）：
 *  1. 形态值 morph 平滑逼近目标（TREE=0 / SCATTER=0.55 / BURST=1）
 *  2. 旋转：捏合速度驱动 + 惯性衰减 + 手位置微调
 *  3. 粒子：只写几个 uniform，位置/闪烁/形态全在 GPU 算
 *  4. 星空/流星：散开模式下数量、频率、亮度提升
 *  5. 星星：始终置顶可见，散开时移到视觉中心偏上
 *  6. 渲染 + 后期
 */
import { CONFIG, STATE, applyQuality } from './config.js';
import { initScene, composer, controls, mainGroup, clock, renderer } from './scene.js';
import {
    createTree, updateStar, updateGifts, updateGroundGlow,
    setStarBoost, updateStarPixelRatio, applyTheme,
} from './tree.js';
import { initSky, updateSky } from './sky.js';
import { updateParticleUniforms, MORPH_TARGET } from './particles-gpu.js';
import { initPhotos, loadInitialPhotos, updatePhotoBubbles, sortedPhotoParticles } from './photos.js';
import { initGestures, bindSpinControl, bindPhotoPinch } from './gestures.js';
import { initUI, hideLoader, setStatus, onStartClick, bindFullscreenLauncher } from './ui.js';
import { initDemo, isDemoMode, updateDemo } from './demo.js';
import { initPerf, tickPerf } from './perf.js';
import { initFullscreenPlayer, startFullscreen } from './fullscreen.js';
import { initSceneFullscreen } from './scene-fullscreen.js';
import { initTitle } from './title.js';

/* ---- 渲染循环状态（模块级，避免每帧分配） ---- */
let morph = 0;              // 当前形态值 0=树 1=满天
let spinVelocity = 0;       // 捏合驱动的角速度
let rotateAccum = 0;        // 累计自转角
let starBoostPhase = 0;     // 螺旋到达顶部的相位

function boot() {
    const tier = applyQuality();
    console.info(
        `[tree] 画质 ${tier}：星尘 ${CONFIG.particles.foliage} / 螺旋 ${CONFIG.particles.lights} / ` +
        `装饰球 ${CONFIG.particles.ornaments} / 辉光 ${CONFIG.particles.glow} / 微尘 ${CONFIG.particles.dust} / ` +
        `星空 ${CONFIG.particles.stars} / 流星 ${CONFIG.particles.meteors}`
    );

    initDemo(pickRandomPhoto);

    initScene();
    createTree();
    initSky(mainGroup.parent || mainGroup);   // 星空挂在 scene 上，不随树转
    initPhotos();
    initFullscreenPlayer();
    initSceneFullscreen();     // 场景全屏（圣诞树占满屏幕）
    initTitle();
    initUI();
    initPerf();

    // 捏合速度 → 旋转
    bindSpinControl((velocity) => {
        spinVelocity = velocity;
    });

    // 捏合速度 → 照片放大/旋转（照片交互）
    bindPhotoPinch((speed) => {
        applyPhotoPinch(speed);
    });

    // 全屏相册入口
    bindFullscreenLauncher(playFullscreenPhotos);

    animate();
    hideLoader();

    loadInitialPhotos();

    if (isDemoMode()) return;

    onStartClick(async () => {
        setStatus('正在加载手势模型…');
        const ok = await initGestures();
        if (!ok) console.info('[tree] 手势不可用：鼠标拖拽/双指缩放/按钮都能玩');
    });
}

function pickRandomPhoto() {
    const photos = sortedPhotoParticles();
    return photos.length ? photos[Math.floor(Math.random() * photos.length)].group : null;
}

/** 全屏播放当前所有照片。 */
export function playFullscreenPhotos(startIndex = 0) {
    const bubbles = sortedPhotoParticles();
    // 只播用户真正有 url 的照片（占位图 url 为空，会被过滤掉）
    const items = bubbles.filter((b) => b.url).map((b) => ({ url: b.url, name: b.name || '' }));

    if (!items.length) {
        setStatus('还没有你的照片 · 先点「照片」上传，再全屏播放');
        // 顺手把控制面板展开，让用户看到「照片」按钮
        import('./ui.js').then((m) => m.togglePanel(false)).catch(() => {});
        return false;
    }

    startFullscreen(items, startIndex, () => {
        setStatus('已退出全屏 · 回到圣诞树');
    });
    return true;
}

/** 照片捏合速度 → 传给 photos.js */
function applyPhotoPinch(speed) {
    if (STATE.mode !== 'FOCUS') return;
    const target = STATE.focusTarget;
    if (!target || !target.userData) return;
    // photos.js 会在 updatePhotoBubbles 里读取这个值
    target.userData.pinchSpeed = speed;
}

/* ============================================================
 * 主循环
 * ============================================================ */

function animate() {
    requestAnimationFrame(animate);

    const dt = Math.min(clock.getDelta(), 0.1);
    const time = clock.elapsedTime;
    const pr = renderer.getPixelRatio();

    updateDemo(dt, pickRandomPhoto);

    // ---------- 形态平滑逼近（帧率无关） ----------
    const targetMorph = MORPH_TARGET[STATE.mode] ?? 0;
    morph += (targetMorph - morph) * (1 - Math.exp(-3.4 * dt));

    // ---------- 旋转 ----------
    updateRotation(dt);

    /**
     * ---------- 螺旋与星星的联动 ----------
     *
     * 金色螺旋绕 11 圈，每转完一圈就是一次「经过树顶」的脉冲。
     * 用 sin 提取周期，让星星在这个瞬间增强发光 —— 这样螺旋和星星
     * 产生连续的视觉联系，而不是两个孤立的东西。
     */
    const spiralPhase = (rotateAccum * CONFIG.particles.spiralTurns) / (Math.PI * 2);
    const pulse = Math.max(0, Math.sin(spiralPhase * Math.PI * 2));
    starBoostPhase = Math.pow(pulse, 6);
    setStarBoost(starBoostPhase * (1 - morph * 0.7));

    // ---------- 粒子：只更新 uniform ----------
    mainGroup.updateMatrixWorld(true);
    updateParticleUniforms({
        time,
        morph,
        rotate: rotateAccum,
        pixelRatio: pr,
        starBoost: starBoostPhase,
    });

    // ---------- 其它系统 ----------
    updatePhotoBubbles(dt, STATE.mode);
    updateStar(dt, morph);
    updateStarPixelRatio(pr);
    updateGifts(morph);
    updateGroundGlow(morph);
    updateSky(time, dt, pr, morph);

    controls.update();
    composer.render();

    tickPerf(dt, (msg) => setStatus(msg));
}

/**
 * 旋转逻辑：
 *  - 捏合速度直接叠加到角速度
 *  - 松手后指数衰减（惯性）
 *  - 无手时慢速自动旋转，画面不死
 */
function updateRotation(dt) {
    const baseSpin = STATE.mode === 'TREE' ? 0.22 : 0.12;

    // 惯性衰减
    spinVelocity *= Math.exp(-CONFIG.gestures.pinchInertia * dt);

    // 手的横向位置微调朝向（保留原有手感）
    if (STATE.hand.detected && STATE.mode !== 'FOCUS') {
        const targetY = STATE.hand.x * Math.PI * 0.5;
        STATE.rotation.y += (targetY - STATE.rotation.y) * 2.4 * dt;
    } else {
        STATE.rotation.y += (0 - STATE.rotation.y) * 0.8 * dt;
    }

    const autoSpin = STATE.userControllingCamera ? 0 : baseSpin;
    rotateAccum += (autoSpin + spinVelocity) * dt;

    mainGroup.rotation.y = STATE.rotation.y;
    mainGroup.rotation.x = STATE.rotation.x;
}

boot();
