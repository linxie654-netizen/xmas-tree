/**
 * MediaPipe 手势识别。
 *
 * 设计前提：这一整块都是「锦上添花」。没有摄像头、用户拒绝授权、CDN 连不上，
 * 都只会让手势失效，绝不能影响 3D 场景的渲染 —— 旧版本把 `await initMediaPipe()`
 * 放在 init() 里且没有兜底，模型下载一失败就永远停在 loading 界面。
 */
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';
import { CONFIG, STATE } from './config.js';
import { particleSystem } from './particle.js';
import { setStatus, setDebug } from './ui.js';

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
        handLandmarker = await HandLandmarker.createFromOptions(vision, {
            // 自己下载的好处：能竞速换源、能把「下载中」反馈给用户；
            // 两路都失败时退回按路径加载，让 MediaPipe 自己再试一次。
            baseOptions: buffer
                ? { modelAssetBuffer: buffer, delegate: 'GPU' }
                : { modelAssetPath: MODEL_PATH, delegate: 'GPU' },
            runningMode: 'VIDEO',
            numHands: 1,
        });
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

/**
 * 并行下载手势模型，先到先用：jsDelivr 与「同源的本地文件」竞速。
 * 慢的那路在另一路成功时 abort，避免白等 3 分钟。
 * @returns {Promise<Uint8Array|null>} 两路都失败返回 null，由调用方退回按路径加载
 */
async function loadModelBuffer() {
    setStatus('正在下载手势模型…');

    const sources = [
        ['jsDelivr', MODEL_CDN],
        ['本机', MODEL_PATH],
    ];
    const controllers = sources.map(() => new AbortController());

    const download = async ([label, url], controller) => {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) throw new Error(`${label} HTTP ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
    };

    try {
        return await Promise.any(
            sources.map((source, index) =>
                download(source, controllers[index]).then((bytes) => {
                    controllers.forEach((c, j) => {
                        if (j !== index) c.abort();
                    });
                    return bytes;
                })
            )
        );
    } catch (err) {
        console.warn('[tree] 两路模型都没下来，改由 MediaPipe 按路径自己加载', err);
        return null;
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
 */
function processGestures(result) {
    if (!result.landmarks?.length) {
        STATE.hand.detected = false;
        setStatus('未检测到手');
        setDebug('—');
        return;
    }

    const lm = result.landmarks[0];
    const wrist = lm[0];
    const middleMCP = lm[9];   // 中指指根

    // 以「手腕→中指指根」为基准长度，抵消远近带来的尺度差异。
    // 这道门槛必须在写 STATE.hand 之前：手太小说明人离得很远或识别不稳，
    // 此时的坐标抖得厉害，一旦写进去就会直接甩动 SCATTER 模式下的视角。
    const handSize = Math.hypot(middleMCP.x - wrist.x, middleMCP.y - wrist.y);
    if (handSize < CONFIG.gestures.minHandSize) {
        STATE.hand.detected = false;
        return;
    }

    STATE.hand.detected = true;

    // 取负号做镜像：预览画面用 CSS scaleX(-1) 翻转过（照镜子的直觉），
    // 而 MediaPipe 给的是未翻转的原始坐标。不翻的话，用户看着预览里手往右移，
    // 树却往反方向转 —— 画面和操作对不上。
    STATE.hand.x = -(middleMCP.x - 0.5) * 2;
    STATE.hand.y = (middleMCP.y - 0.5) * 2;

    const tips = [lm[8], lm[12], lm[16], lm[20]];
    const avgTipDist =
        tips.reduce((sum, t) => sum + Math.hypot(t.x - wrist.x, t.y - wrist.y), 0) / tips.length;

    const extensionRatio = avgTipDist / handSize;
    const pinchRatio = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y) / handSize;

    setDebug(
        `size ${handSize.toFixed(3)} · ext ${extensionRatio.toFixed(2)} · pinch ${pinchRatio.toFixed(2)}`
    );

    const g = CONFIG.gestures;

    // 先判握拳：否则大拇指贴近食指时会被误判成「捏合」
    if (extensionRatio < g.fistExtensionRatio) {
        STATE.mode = 'TREE';
        STATE.focusTarget = null;
    } else if (pinchRatio < g.pinchRatio) {
        if (STATE.mode !== 'FOCUS') {
            STATE.mode = 'FOCUS';
            const photos = particleSystem.filter((p) => p.type === 'PHOTO');
            STATE.focusTarget = photos.length
                ? photos[Math.floor(Math.random() * photos.length)].mesh
                : null;
        }
    } else if (extensionRatio > g.openExtensionRatio) {
        STATE.mode = 'SCATTER';
        STATE.focusTarget = null;
    }

    setStatus(MODE_LABEL[STATE.mode] ?? STATE.mode);
}
