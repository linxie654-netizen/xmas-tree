/**
 * MediaPipe 手势识别。
 *
 * 设计前提：这一整块都是「锦上添花」。没有摄像头、用户拒绝授权、CDN 连不上，
 * 都只会让手势失效，绝不能影响 3D 场景的渲染 —— 旧版本把 `await initMediaPipe()`
 * 放在 init() 里且没有兜底，模型下载一失败就永远停在 loading 界面。
 */
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';
import { CONFIG, STATE } from './config.js';
import { setStatus, setDebug, setMode } from './ui.js';

const WASM_PATH = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/wasm';
// 手势模型已本地化：storage.googleapis.com 在部分网络下不可达，原线上路径会让
// 手势初始化永久卡在「正在加载手势模型…」。文件见 vendor/mediapipe/。
const MODEL_PATH = './vendor/mediapipe/hand_landmarker.task';

/**
 * 同一份模型文件的第二个来源：jsDelivr 缓存本仓库的文件。
 *
 * 实测（同样的 7.8 MB，同一个网络）：GitHub Pages 单文件要 198 秒，jsDelivr
 * 只要 4 秒 —— Pages 对大文件限速，不换源的话线上手势会一直转圈。
 * 两个来源竞速，谁先下完用谁，慢的那个 abort 掉。
 */
const MODEL_CDN =
    'https://cdn.jsdelivr.net/gh/linxie654-netizen/xmas-tree@main/vendor/mediapipe/hand_landmarker.task';

const MODE_LABEL = {
    TREE: '握拳 · 聚成树',
    SCATTER: '张开 · 星云',
    FOCUS: '捏合 · 看照片',
};

// 连续出错多少帧才提示用户（偶发单帧失败不值得打扰）
const ERROR_LIMIT = 30;

let handLandmarker = null;
let video = null;
let lastVideoTime = -1;
let consecutiveErrors = 0;

/** @returns {Promise<boolean>} 手势是否成功启用 */
export async function initGestures() {
    video = document.getElementById('webcam');

    try {
        const vision = await FilesetResolver.forVisionTasks(WASM_PATH);
        const buffer = await loadModelBuffer();
        if (!buffer) {
            // 两路都没下来（弱网/被墙）：宁可明确告知，也不要一直转圈
            disableWebcamUI('手势模型没下下来（网络太慢）· 触摸照样能玩');
            return false;
        }
        handLandmarker = await createLandmarker(vision, buffer);
    } catch (err) {
        console.warn('[tree] 手势模型加载失败，仅鼠标模式可用', err);
        disableWebcamUI('手势模型加载失败 · 触摸照样能玩');
        return false;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
        // 安卓平板用 http://内网IP 打开时走的就是这条：不是没摄像头，
        // 而是非安全上下文不给 getUserMedia。单指/按钮照样能玩。
        disableWebcamUI('手势需 https 或 localhost · 触摸照样能玩');
        return false;
    }

    try {
        const stream = await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
        });
        video.srcObject = stream;
        video.addEventListener('loadeddata', predictWebcam, { once: true });
        setStatus('摄像头已开启，伸手试试');
        return true;
    } catch (err) {
        console.warn('[tree] 摄像头不可用', err);
        disableWebcamUI('摄像头不可用 · 触摸照样能玩');
        return false;
    }
}

/** 弱网下 7.6 MB 可能要几分钟，超过这个时间就直接放弃，别让用户干等。 */
const DOWNLOAD_TIMEOUT = 150000;
/** 模型下完就扔进 CacheStorage：下次刷新（或断网重开）直接命中，不用再等。 */
const MODEL_CACHE_NAME = 'xmas-hand-model-v1';

/**
 * GPU 推理在部分安卓设备/驱动上会直接失败，退回 CPU 还能用（慢一点但能识别）。
 * numHands: 2 —— 录像里用户常常一只手张开、另一只手捏照片；
 * 只认 1 只手时 MediaPipe 会把张开那只挑走，捏合永远轮不到。
 */
async function createLandmarker(vision, buffer) {
    const base = buffer ? { modelAssetBuffer: buffer } : { modelAssetPath: MODEL_PATH };
    try {
        return await HandLandmarker.createFromOptions(vision, {
            baseOptions: { ...base, delegate: 'GPU' },
            runningMode: 'VIDEO',
            numHands: 2,
        });
    } catch (err) {
        console.warn('[tree] GPU 推理不可用，退回 CPU', err);
        setStatus('GPU 不可用，改用 CPU 识别…');
        return HandLandmarker.createFromOptions(vision, {
            baseOptions: { ...base, delegate: 'CPU' },
            runningMode: 'VIDEO',
            numHands: 2,
        });
    }
}

/** 状态条更新节流：进度每秒刷几次就够，太频繁反而拖慢下载。 */
function throttleStatus(build) {
    let last = 0;
    return () => {
        const now = Date.now();
        if (now - last < 400) return;
        last = now;
        setStatus(build());
    };
}

async function readModelCache() {
    if (!('caches' in window)) return null;
    try {
        const cache = await caches.open(MODEL_CACHE_NAME);
        const hit = await cache.match(MODEL_CDN);
        return hit ? new Uint8Array(await hit.arrayBuffer()) : null;
    } catch {
        return null;
    }
}

async function writeModelCache(bytes) {
    if (!('caches' in window)) return;
    try {
        const cache = await caches.open(MODEL_CACHE_NAME);
        await cache.put(
            MODEL_CDN,
            new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } })
        );
    } catch (err) {
        // 隐身模式/配额不足都会走到这里，不影响这一次使用
        console.warn('[tree] 模型缓存写入失败', err);
    }
}

/**
 * 下载手势模型：先看 CacheStorage，再走 jsDelivr（单流吃满带宽），
 * 只有「主源报错」或「12 秒还没下到 600KB」才把同源副本也挂上一起抢。
 *
 * 全程把已下载 MB 写进状态条 —— 7.6 MB 在弱网下要一两分钟，
 * 没有进度的话用户只会觉得页面卡死了（真实用户反馈过）。
 * @returns {Promise<Uint8Array|null>} 全部失败返回 null
 */
async function loadModelBuffer() {
    const cached = await readModelCache();
    if (cached) {
        setStatus('手势模型来自本机缓存，正在初始化…');
        return cached;
    }

    const controllers = [];
    const progress = new Map();

    const report = throttleStatus(() => {
        let got = 0;
        let total = 0;
        progress.forEach((p) => {
            got = Math.max(got, p.got);
            total = Math.max(total, p.total);
        });
        if (!total) return '正在下载手势模型…（下载期间触摸也能玩）';
        const mb = (bytes) => (bytes / 1048576).toFixed(1);
        // content-length 可能是 gzip 后的长度，出现 got > total 时只报已下载量，别报一个假的百分比
        if (got > total) return `手势模型已下载 ${mb(got)} MB · 触摸也能玩`;
        const pct = Math.min(99, Math.round((got / total) * 100));
        return `手势模型 ${mb(got)} / ${mb(total)} MB（${pct}%）· 触摸也能玩`;
    });
    report();

    const download = async (label, url) => {
        const controller = new AbortController();
        controllers.push(controller);
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) throw new Error(`${label} HTTP ${res.status}`);

        const total = Number(res.headers.get('content-length')) || 0;
        progress.set(label, { got: 0, total });

        if (!res.body) {
            const whole = new Uint8Array(await res.arrayBuffer());
            progress.set(label, { got: whole.length, total: whole.length });
            report();
            return whole;
        }

        const reader = res.body.getReader();
        const chunks = [];
        let got = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            got += value.length;
            progress.set(label, { got, total });
            report();
        }
        const bytes = new Uint8Array(got);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.length;
        }
        return bytes;
    };

    const maxGot = () => {
        let got = 0;
        progress.forEach((p) => {
            got = Math.max(got, p.got);
        });
        return got;
    };

    let localStarted = null;
    const startLocal = () => {
        if (!localStarted) {
            console.info('[tree] 启用同源副本下载手势模型');
            localStarted = download('本机', MODEL_PATH);
        }
        return localStarted;
    };

    const primary = download('jsDelivr', MODEL_CDN).catch(async (err) => {
        console.warn('[tree] jsDelivr 下载失败，改用同源副本', err);
        return startLocal();
    });

    // 慢启动兜底：12 秒还没到 600KB 就别干等了
    const slowStart = new Promise((resolve) => {
        setTimeout(async () => {
            if (maxGot() >= 600 * 1024) return; // 主源够快，这条不参与竞速
            resolve(await startLocal());
        }, 12000);
    });

    const timer = setTimeout(() => controllers.forEach((c) => c.abort()), DOWNLOAD_TIMEOUT);
    try {
        const bytes = await Promise.any([primary, slowStart]);
        controllers.forEach((c) => c.abort());
        setStatus('手势模型下载完成，正在初始化…');
        await writeModelCache(bytes);
        return bytes;
    } catch (err) {
        console.warn('[tree] 手势模型没下来', err);
        return null;
    } finally {
        clearTimeout(timer);
    }
}

function disableWebcamUI(message) {
    const wrapper = document.getElementById('webcam-wrapper');
    if (wrapper) wrapper.style.display = 'none';
    setStatus(message);
}

function predictWebcam() {
    // rAF 必须排在最前：一旦 detectForVideo 抛错（video 尚未就绪、GPU 上下文
    // 丢失、ROI 异常），循环就再也排不上队，手势会在余下的整个会话里静默失效。
    requestAnimationFrame(predictWebcam);

    if (!handLandmarker || video.currentTime === lastVideoTime) return;
    lastVideoTime = video.currentTime;

    try {
        processGestures(handLandmarker.detectForVideo(video, performance.now()));
    } catch (err) {
        // 偶发一帧失败无所谓，下一帧再来；连续失败才值得提醒
        if (++consecutiveErrors === ERROR_LIMIT) {
            console.warn(`[tree] 手势识别连续 ${ERROR_LIMIT} 帧出错，已降级为鼠标操作`, err);
            setStatus('手势识别异常 · 鼠标仍可操作');
        }
        return;
    }

    consecutiveErrors = 0;
}

/**
 * 用「相对比例」而非绝对像素距离判定手势，
 * 这样手离摄像头远近不同也能稳定识别。
 * 导出是为了能在浏览器控制台里喂合成关键点做回归检查。
 */
export function processGestures(result) {
    const g = CONFIG.gestures;
    const hands = [];

    for (const lm of result.landmarks || []) {
        const wrist = lm[0];
        const middleMCP = lm[9];   // 中指指根

        // 以「手腕→中指指根」为基准长度，抵消远近带来的尺度差异。
        // 这道门槛必须在写 STATE.hand 之前：手太小说明人离得很远或识别不稳，
        // 此时的坐标抖得厉害，一旦写进去就会直接甩动 SCATTER 模式下的视角。
        const handSize = Math.hypot(middleMCP.x - wrist.x, middleMCP.y - wrist.y);
        if (handSize < g.minHandSize) continue;

        const finger = (i) => Math.hypot(lm[i].x - wrist.x, lm[i].y - wrist.y) / handSize;
        const fingers = [finger(8), finger(12), finger(16), finger(20)]; // 食 中 无名 小指
        const extensionRatio = (fingers[0] + fingers[1] + fingers[2] + fingers[3]) / 4;
        const pinchRatio = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y) / handSize;

        // 「捏 / 指」的两种真实做法：
        //  1) 拇指食指指尖相碰（pinchRatio 很小），食指是伸出的；
        //  2) 只伸食指、其余三指蜷起（录像里用户就是这么捏的，pinchRatio 约 1.0）。
        const thumbIndexPinch = pinchRatio < g.pinchRatio && fingers[0] > 1.45;
        const pointing = fingers[0] > 1.45 && fingers[1] < 0.95 && fingers[2] < 0.95 && fingers[3] < 0.95;

        let gesture = null;
        if (thumbIndexPinch || pointing) gesture = 'FOCUS';
        else if (extensionRatio < g.fistExtensionRatio) gesture = 'TREE';
        else if (extensionRatio > g.openExtensionRatio) gesture = 'SCATTER';

        hands.push({ lm, middleMCP, handSize, fingers, extensionRatio, pinchRatio, gesture });
    }

    if (!hands.length) {
        STATE.hand.detected = false;
        setStatus('未检测到手');
        setDebug('—');
        return;
    }

    STATE.hand.detected = true;

    // 两只手同时在画面里时按优先级取一只：捏照片 > 握拳 > 张开。
    // 用户常一边手张开、另一边手捏，旧代码只取 MediaPipe 给的第一只手（往往是张开那只）。
    const active =
        hands.find((h) => h.gesture === 'FOCUS') ||
        hands.find((h) => h.gesture === 'TREE') ||
        hands.find((h) => h.gesture === 'SCATTER') ||
        hands[0];

    // 取负号做镜像：预览画面用 CSS scaleX(-1) 翻转过（照镜子的直觉），
    // 而 MediaPipe 给的是未翻转的原始坐标。不翻的话，用户看着预览里手往右移，
    // 树却往反方向转 —— 画面和操作对不上。
    STATE.hand.x = -(active.middleMCP.x - 0.5) * 2;
    STATE.hand.y = (active.middleMCP.y - 0.5) * 2;

    setDebug(
        `size ${active.handSize.toFixed(3)} · ext ${active.extensionRatio.toFixed(2)} · pinch ${active.pinchRatio.toFixed(2)} · f ${active.fingers.map((n) => n.toFixed(2)).join('/')} · hands ${hands.length}`
    );

    if (active.gesture === 'FOCUS') {
        // 走 setMode 统一入口：一张照片都没有时会提示「先选照片」，
        // 而不是进了 FOCUS 却没有任何东西飞出来
        if (STATE.mode !== 'FOCUS') setMode('FOCUS');
    } else if (active.gesture === 'TREE') {
        STATE.mode = 'TREE';
        STATE.focusTarget = null;
    } else if (active.gesture === 'SCATTER') {
        STATE.mode = 'SCATTER';
        STATE.focusTarget = null;
    }

    setStatus(MODE_LABEL[STATE.mode] ?? STATE.mode);
}
