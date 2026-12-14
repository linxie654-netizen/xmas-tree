/**
 * 入口：搭场景 → 起渲染循环 → 等用户点「开始」再开音乐和摄像头。
 *
 * 为什么不是一进页面就开摄像头：浏览器要求手势/音频必须由用户交互触发，
 * 而且一上来就弹摄像头权限会吓人。开始页只做一件事：拿到那一次点击。
 */
import { CONFIG, STATE, applyQuality } from './config.js';
import { initScene, composer, controls, mainGroup, clock } from './scene.js';
import { createTree, createDust, updateStar } from './tree.js';
import { createSnow, updateSnow } from './snow.js';
import { initPhotos, loadInitialPhotos, updatePhotoBubbles, sortedPhotoParticles } from './photos.js';
import { updateParticles } from './particle.js';
import { initGestures } from './gestures.js';
import { initUI, hideLoader, setStatus, onStartClick } from './ui.js';
import { initDemo, isDemoMode, updateDemo } from './demo.js';
import { initPerf, tickPerf } from './perf.js';

function boot() {
    const tier = applyQuality();
    console.info(
        `[tree] 画质档位：${tier}（树叶 ${CONFIG.particles.foliage} / 灯带 ${CONFIG.particles.lights} / ` +
        `挂球 ${CONFIG.particles.ornaments} / 金尘 ${CONFIG.particles.dust} / 雪花 ${CONFIG.particles.snow}）`
    );

    initDemo(pickRandomPhoto);

    initScene();
    createTree();
    createDust();
    createSnow();
    initPhotos();
    initUI();
    initPerf();

    // 先让画面动起来，别等模型下载
    animate();
    hideLoader();

    loadInitialPhotos();

    if (isDemoMode()) return;

    // 点「开始」才开摄像头（音乐在 ui.js 里同步触发）
    onStartClick(async () => {
        setStatus('正在加载手势模型…');
        const ok = await initGestures();
        if (!ok) console.info('[tree] 手势不可用：鼠标拖拽/双指缩放/按钮都能玩');
    });
}

/** 随机挑一张照片作为 FOCUS 目标。 */
function pickRandomPhoto() {
    const photos = sortedPhotoParticles();
    return photos.length ? photos[Math.floor(Math.random() * photos.length)].mesh : null;
}

let lastFrame = 0;

function animate(now = 0) {
    requestAnimationFrame(animate);

    const dt = Math.min(clock.getDelta(), 0.1);
    const elapsed = clock.elapsedTime;
    lastFrame = now;

    updateDemo(dt, pickRandomPhoto);
    updateRotation(dt);

    // FOCUS 需要把世界坐标换算回 mainGroup 局部坐标，matrixWorld 必须先刷新
    mainGroup.updateMatrixWorld(true);

    updatePhotoBubbles(dt, STATE.mode);
    updateParticles(dt, STATE.mode, STATE.focusTarget, elapsed);
    updateSnow(dt);
    updateStar(dt);

    controls.update();
    composer.render();

    tickPerf(dt, (msg) => setStatus(msg));
}

/**
 * 树的旋转：
 *  - 有手：手左右移动 → 绕 Y 转；上下移动 → 轻微俯仰
 *  - 没手：自己慢慢转（不会停死）
 *  - 拖拽时暂停自动旋转
 */
function updateRotation(dt) {
    const g = CONFIG.gestures;

    if (STATE.hand.detected && STATE.mode !== 'FOCUS') {
        const targetY = STATE.hand.x * Math.PI * 0.85;
        const targetX = STATE.hand.y * Math.PI * 0.18;
        STATE.rotation.y += (targetY - STATE.rotation.y) * g.handRotateGain * dt;
        STATE.rotation.x += (targetX - STATE.rotation.x) * g.handTiltGain * dt;
    } else if (!STATE.userControllingCamera) {
        // 自动旋转：聚成树时稍快，其他状态更慢
        const spin = STATE.mode === 'TREE' ? 0.24 : 0.1;
        STATE.rotation.y += spin * dt;
        if (STATE.mode === 'TREE' || STATE.mode === 'FOCUS') {
            STATE.rotation.x += (0 - STATE.rotation.x) * 2.0 * dt;
        }
    }

    mainGroup.rotation.y = STATE.rotation.y;
    mainGroup.rotation.x = STATE.rotation.x;
}

boot();
