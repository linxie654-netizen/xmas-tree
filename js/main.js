/**
 * 入口：搭场景 → 起渲染循环 → 等用户点「开始」再开音乐和摄像头。
 *
 * 渲染管线（每帧）：
 *  1. 更新形态目标值（morph）并平滑逼近
 *  2. 更新旋转（手势捏合速度驱动 + 惯性衰减）
 *  3. 只往 shader 里写几个 uniform —— 粒子位置/闪烁全在 GPU 算
 *  4. 星空/流星（CPU 侧只有少量流星状态）
 *  5. 渲染 + 后期
 */
import { CONFIG, STATE, applyQuality } from './config.js';
import { initScene, composer, controls, mainGroup, clock, renderer } from './scene.js';
import { createTree, updateTree, updateStar, applyTheme } from './tree.js';
import { initSky, updateSky } from './sky.js';
import { updateParticleUniforms, MORPH_TARGET } from './particles-gpu.js';
import { initPhotos, loadInitialPhotos, updatePhotoBubbles, sortedPhotoParticles } from './photos.js';
import { initGestures, bindSpinControl } from './gestures.js';
import { initUI, hideLoader, setStatus, onStartClick, bindFullscreenLauncher } from './ui.js';
import { initDemo, isDemoMode, updateDemo } from './demo.js';
import { initPerf, tickPerf } from './perf.js';
import { initFullscreenPlayer, startFullscreen } from './fullscreen.js';

let morph = 0;            // 当前形态值（0=树 1=满天）
let spinVelocity = 0;     // 捏合驱动的额外角速度
let rotateAccum = 0;      // 累计自转角

function boot() {
    const tier = applyQuality();
    console.info(
        `[tree] 画质档位：${tier}（星尘 ${CONFIG.particles.foliage} / 螺旋 ${CONFIG.particles.lights} / ` +
        `微尘 ${CONFIG.particles.dust} / 星空 ${CONFIG.particles.stars} / 流星 ${CONFIG.particles.meteors}）`
    );

    initDemo(pickRandomPhoto);

    initScene();
    createTree();
    initSky(mainGroup.parent || mainGroup);   // 星空挂在 scene 上，不随树转
    initPhotos();
    initFullscreenPlayer();
    initUI();
    initPerf();

    // 手势捏合速度 → 旋转（由 gestures.js 每帧写入 STATE.spin.velocity）
    bindSpinControl((velocity) => {
        spinVelocity = velocity;
    });

    // 全屏相册入口（按钮和 F 键都走这里）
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
    // photos.js 的 sortedPhotoParticles() 返回 { group, name, url, ... }
    const bubbles = sortedPhotoParticles();
    const items = bubbles
        .filter((b) => b.url)
        .map((b) => ({ url: b.url, name: b.name || '' }));

    if (!items.length) {
        setStatus(bubbles.length ? '照片还没加载完，稍等一秒再试' : '还没有照片 · 先点「照片」上传');
        return false;
    }

    startFullscreen(items, startIndex, () => {
        setStatus('已退出全屏 · 回到圣诞树');
    });
    return true;
}

let lastTime = 0;

function animate() {
    requestAnimationFrame(animate);

    const dt = Math.min(clock.getDelta(), 0.1);
    const time = clock.elapsedTime;
    lastTime = time;

    updateDemo(dt, pickRandomPhoto);

    // ---------- 形态平滑逼近 ----------
    const target = MORPH_TARGET[STATE.mode] ?? 0;
    const k = 1 - Math.exp(-4.2 * dt);   // 帧率无关
    morph += (target - morph) * k;

    // ---------- 旋转：自动 + 捏合驱动 + 惯性 ----------
    updateRotation(dt);

    // ---------- 只更新 uniform ----------
    mainGroup.updateMatrixWorld(true);
    updateParticleUniforms({
        time,
        morph,
        rotate: rotateAccum,
        pixelRatio: renderer.getPixelRatio(),
    });

    updatePhotoBubbles(dt, STATE.mode);
    updateTree(dt);
    updateStar(dt);
    updateSky(time, dt, renderer.getPixelRatio());

    controls.update();
    composer.render();

    tickPerf(dt, (msg) => setStatus(msg));
}

/**
 * 旋转逻辑：
 *  - 捏合速度（spinVelocity）直接叠加到角速度上
 *  - 松手后按指数衰减（惯性）
 *  - 没有手时保持一个很慢的自动自转，画面不死
 */
function updateRotation(dt) {
    const baseSpin = STATE.mode === 'TREE' ? 0.22 : 0.1;

    // 惯性衰减
    spinVelocity *= Math.exp(-CONFIG.gestures.pinchInertia * dt);

    // 有手时按手的横向位置微调朝向（保留原来的手感）
    if (STATE.hand.detected && STATE.mode !== 'FOCUS') {
        const targetY = STATE.hand.x * Math.PI * 0.5;
        STATE.rotation.y += (targetY - STATE.rotation.y) * 2.4 * dt;
    } else {
        STATE.rotation.y += (0 - STATE.rotation.y) * 0.8 * dt;
    }

    // 累计自转 = 基础 + 捏合驱动
    const autoSpin = STATE.userControllingCamera ? 0 : baseSpin;
    rotateAccum += (autoSpin + spinVelocity) * dt;

    mainGroup.rotation.y = STATE.rotation.y;
    mainGroup.rotation.x = STATE.rotation.x;
}

boot();
