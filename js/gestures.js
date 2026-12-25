/**
 * MediaPipe 手势识别 + 状态机。
 *
 * 状态优先级（高 → 低）：
 *   FOCUS（捏合看照片）> BURST（双手张开满天）> TREE（握拳）> SCATTER（单手张开）
 *
 * 设计要点：
 *  - 识别限频（CONFIG.gestures.detectFps），不跟渲染抢主线程
 *  - 防抖：连续 N 帧同一结果才真正切状态，避免闪一下就乱跳
 *  - 整块都是「锦上添花」：没摄像头/被墙/加载失败都只影响手势，场景照常渲染
 */
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';
import { CONFIG, STATE, setStateMode } from './config.js';
import { setStatus, setDebug, setMode } from './ui.js';
import { drawHands, initHandOverlay } from './hand-overlay.js';

const WASM_PATH = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/wasm';
const MODEL_PATH = './vendor/mediapipe/hand_landmarker.task';
/** 同一份模型的第二来源：GitHub Pages 对大文件限速到 ~200s，jsDelivr 只要几秒 */
const MODEL_CDN =
    'https://cdn.jsdelivr.net/gh/linxie654-netizen/xmas-tree@main/vendor/mediapipe/hand_landmarker.task';

const DOWNLOAD_TIMEOUT = 150000;
const MODEL_CACHE_NAME = 'xmas-hand-model-v1';

const MODE_LABEL = {
    TREE: '✊ 握拳 · 聚成圣诞树',
    SCATTER: '🖐 张手 · 星光散开',
    BURST: '🖐 张手 · 星光散开',
    FOCUS: '🤏 左手捏合 · 看照片',
};

const ERROR_LIMIT = 30;

let handLandmarker = null;
let video = null;
let lastVideoTime = -1;
let consecutiveErrors = 0;

/* 防抖状态 */
let candidateMode = null;
let candidateFrames = 0;
/** 候选开始计时（稳住 confirmHoldMs 才切换） */
let candidateSince = 0;
/** 没照片时 FOCUS 冷却，避免反复尝试 */
let focusCooldownUntil = 0;

/* 识别限频 */
let lastDetectAt = 0;

/* 手指计数抗抖状态（按左右手标签分别保存，避免两只手互相污染） */
let fingerSticky = {};   // 上一帧每根手指的伸直状态（迟滞用），key = 'Left' / 'Right' / 'idx0'
let countHistory = {};   // 最近 5 帧四指计数（中位滤波），key 同上

/* ---------------- 摄像头开关状态 ---------------- */
/** MediaStream 必须存到模块级，否则无法 stop()，摄像头红点会一直亮 */
let mediaStream = null;
/** 识别循环的 rAF id，用于停止循环 */
let rafId = null;
/** 摄像头是否处于开启状态 */
let cameraOn = false;
/** 状态变化回调（UI 用来更新按钮） */
let cameraChangeCb = null;

export function onCameraChange(fn) {
    cameraChangeCb = fn;
}

export function isCameraOn() {
    return cameraOn;
}

export function isGestureReady() {
    return Boolean(handLandmarker) && Boolean(video && video.videoWidth) && cameraOn;
}

/** @returns {Promise<boolean>} 手势是否成功启用 */
export async function initGestures() {
    video = document.getElementById('webcam');

    try {
        const vision = await FilesetResolver.forVisionTasks(WASM_PATH);
        const buffer = await loadModelBuffer();
        if (!buffer) {
            disableWebcamUI('手势模型没下下来（网络太慢）· 触摸照样能玩');
            return false;
        }
        handLandmarker = await createLandmarker(vision, buffer);
    } catch (err) {
        console.warn('[tree] 手势模型加载失败，仅鼠标/触摸模式可用', err);
        disableWebcamUI('手势模型加载失败 · 触摸照样能玩');
        return false;
    }

    return startCamera();
}

/**
 * 打开摄像头并开始识别。
 * 模型已经加载过时，可以直接调用它来「重新打开」摄像头。
 * @returns {Promise<boolean>}
 */
export async function startCamera() {
    if (cameraOn) return true;

    if (!navigator.mediaDevices?.getUserMedia) {
        disableWebcamUI('手势需 https 或 localhost · 触摸照样能玩');
        return false;
    }

    if (!handLandmarker) {
        setStatus('手势模型还没加载好 · 稍等再试');
        return false;
    }

    try {
        // 存到模块级，stop() 才拿得到
        mediaStream = await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
            audio: false,
        });

        if (!video) video = document.getElementById('webcam');
        video.srcObject = mediaStream;

        // 显示预览窗
        const wrapper = document.getElementById('webcam-wrapper');
        if (wrapper) {
            wrapper.classList.remove('disabled');
            wrapper.style.opacity = '';
        }

        cameraOn = true;
        lastVideoTime = -1;
        consecutiveErrors = 0;
        resetCandidate();

        // 初始化手部骨架叠加层（画在预览窗上）
        initHandOverlay();

        // 等视频真的能播放再开识别循环
        const onReady = () => {
            if (cameraOn) predictWebcam();
        };
        if (video.readyState >= 2) {
            video.play().catch(() => {});
            onReady();
        } else {
            video.addEventListener('loadeddata', onReady, { once: true });
            video.play().catch(() => {});
        }

        setStatus('摄像头已开启 · 伸手试试');
        if (cameraChangeCb) cameraChangeCb(true);
        return true;
    } catch (err) {
        console.warn('[tree] 摄像头不可用', err);
        disableWebcamUI('摄像头不可用 · 触摸照样能玩');
        cameraOn = false;
        if (cameraChangeCb) cameraChangeCb(false);
        return false;
    }
}

/**
 * 关闭摄像头：停止视频流（红点灭）、停止识别循环、隐藏预览窗。
 *
 * 这是「关掉摄像头画面也关掉」的关键：
 *  - stream.getTracks().forEach(t => t.stop()) 才是真正释放硬件
 *  - cancelAnimationFrame 停掉识别循环，避免空转烧 CPU
 *  - video.srcObject = null 清掉引用
 */
export function stopCamera() {
    if (!cameraOn && !mediaStream) return;

    cameraOn = false;

    // 1. 停识别循环
    if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
    }

    // 2. 停视频流（这一步才会让摄像头红灯灭掉）
    if (mediaStream) {
        mediaStream.getTracks().forEach((track) => {
            try {
                track.stop();
            } catch {
                /* 忽略 */
            }
        });
        mediaStream = null;
    }

    // 3. 清视频元素
    if (video) {
        try {
            video.pause();
        } catch {
            /* 忽略 */
        }
        video.srcObject = null;
    }

    // 4. 隐藏预览窗
    const wrapper = document.getElementById('webcam-wrapper');
    if (wrapper) {
        wrapper.classList.add('disabled');
    }

    // 5. 清手势状态，避免残留「上一帧的手」
    STATE.hand.detected = false;
    STATE.hand.hands = 0;
    STATE.spin.pinching = false;
    STATE.spin.velocity = 0;
    lastVideoTime = -1;
    resetCandidate();
    resetSpinControl();

    setStatus('摄像头已关闭 · 触摸/按钮照样能玩');
    if (cameraChangeCb) cameraChangeCb(false);
}

/** 切换摄像头（面板按钮和快捷键都走这里） */
export async function toggleCamera() {
    if (cameraOn) {
        stopCamera();
        return false;
    }
    return startCamera();
}

/* ---------------- 模型加载（带进度 / 缓存 / 降级） ---------------- */

async function createLandmarker(vision, buffer) {
    const base = buffer ? { modelAssetBuffer: buffer } : { modelAssetPath: MODEL_PATH };
    try {
        return await HandLandmarker.createFromOptions(vision, {
            baseOptions: { ...base, delegate: 'GPU' },
            runningMode: 'VIDEO',
            numHands: 2, // 双手满天需要两只手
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
        console.warn('[tree] 模型缓存写入失败', err);
    }
}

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
        const mb = (b) => (b / 1048576).toFixed(1);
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
        progress.forEach((p) => { got = Math.max(got, p.got); });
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

    const slowStart = new Promise((resolve) => {
        setTimeout(async () => {
            if (maxGot() >= 600 * 1024) return;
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

/* ============================================================
 * 预览窗显示 / 隐藏（不影响摄像头与手势识别）
 * ============================================================ */

const PREVIEW_KEY = 'grand-luxury-tree:preview-hidden';
/** 预览窗是否被隐藏（默认隐藏 —— 大多数人不想看到自己） */
let previewHidden = true;

/** 读本地设置 */
try {
    const saved = localStorage.getItem(PREVIEW_KEY);
    // 没有记录时默认隐藏
    previewHidden = saved === null ? true : saved === '1';
} catch {
    previewHidden = true;
}

export function isPreviewHidden() {
    return previewHidden;
}

/**
 * 设置预览窗可见性。
 * @param {boolean} hidden true = 隐藏画面
 */
export function setPreviewHidden(hidden) {
    previewHidden = Boolean(hidden);

    const wrapper = document.getElementById('webcam-wrapper');
    if (wrapper) {
        /**
         * 注意：只改可见性，不停止视频流。
         * 视频元素必须保持「在播放」，MediaPipe 才能继续读到帧。
         * 用 visibility + opacity 隐藏，而不是 display:none ——
         * display:none 在某些浏览器里会让 video 暂停解码。
         */
        if (previewHidden) {
            wrapper.classList.add('preview-hidden');
        } else {
            wrapper.classList.remove('preview-hidden');
        }
    }

    try {
        localStorage.setItem(PREVIEW_KEY, previewHidden ? '1' : '0');
    } catch {
        /* 忽略 */
    }
}

/** 切换预览窗（面板按钮 / 快捷键都走这里） */
export function togglePreview() {
    setPreviewHidden(!previewHidden);
    setStatus(previewHidden ? '已隐藏摄像头画面 · 手势照常' : '已显示摄像头画面');
    return previewHidden;
}

/** 初始化时应用一次 */
export function initPreviewVisibility() {
    setPreviewHidden(previewHidden);
}

/* ---------------- 识别循环（限频） ---------------- */

function predictWebcam() {
    // 用模块级 rafId，stopCamera() 才能取消
    rafId = requestAnimationFrame(predictWebcam);

    if (!cameraOn || !handLandmarker || !video || video.currentTime === lastVideoTime) return;

    // 限频：每帧都跑推理会拖慢渲染，18fps 足够跟手
    const minInterval = 1000 / CONFIG.gestures.detectFps;
    const now = performance.now();
    if (now - lastDetectAt < minInterval) return;
    lastDetectAt = now;
    lastVideoTime = video.currentTime;

    try {
        const result = handLandmarker.detectForVideo(video, now);

        // 画手部骨架（在预览窗上叠加，方便看识别准不准）
        drawHands(result.landmarks, result.handedness ? result.handedness.map((h) => h[0]?.categoryName) : null);

        processGestures(result);
    } catch (err) {
        if (++consecutiveErrors === ERROR_LIMIT) {
            console.warn(`[tree] 手势识别连续 ${ERROR_LIMIT} 帧出错，已降级`, err);
            setStatus('手势识别异常 · 触摸仍可操作');
        }
        return;
    }

    consecutiveErrors = 0;
}

/* ---------------- 状态机 ---------------- */

/**
 * 用「相对比例」判定手势，抵消远近差异。
 * 导出是为了能喂合成关键点做回归检查。
 *
 * 手势规格参考「拾光圣诞」：
 *  - 左手捏住/松开 → 放大/收回照片
 *  - 右手伸 1/2/3/4 指 → 圣诞树/星光云/圣诞花环/爱心
 *  - 双掌拉开/双手合十 → 展开/收回圣诞树
 *
 * 关键改进：识别左右手 + 数手指，让「看照片」和「切形态」不冲突。
 */
export function processGestures(result) {
    const g = CONFIG.gestures;
    const hands = [];
    const landmarks = result.landmarks || [];
    const handedness = result.handedness || [];
    const seenKeys = new Set();

    for (let hi = 0; hi < landmarks.length; hi++) {
        const lm = landmarks[hi];
        const wrist = lm[0];
        const middleMCP = lm[9];
        const handSize = Math.hypot(middleMCP.x - wrist.x, middleMCP.y - wrist.y);
        if (handSize < g.minHandSize) continue;

        // 按 MediaPipe 的左右手标签区分手，避免两只手的历史互相污染
        const handed = handedness[hi] && handedness[hi][0] ? handedness[hi][0].categoryName : null;
        const handKey = handed || `idx${hi}`;
        seenKeys.add(handKey);

        /**
         * 手指伸直判定 —— 改用「关节链长度比」而不是「指尖到手腕距离」。
         *
         * 用户反馈「比一二三四没反应」。根因：
         * 之前用 指尖到手腕距离 / 掌宽，这个值受手掌大小、手离镜头远近、
         * 手腕角度影响很大，同一根手指在不同姿势下差异可达 2 倍。
         *
         * 现在用更稳定的方法：
         *   指尖(TIP) 到 近端指节(PIP) 的距离 / 该手指 MCP 到 TIP 的直线距离
         *
         * 伸直时：链是直的 → 比值接近 1
         * 弯曲时：链是折的 → 比值明显小于 1
         *
         * 每根手指的关键点：MCP/PIP/DIP/TIP
         *   食指 5/6/7/8   中指 9/10/11/12   无名指 13/14/15/16   小指 17/18/19/20
         */
        /**
         * 拇指 + 四指的关节链。
         *
         * 关键修正（用户反馈「五指张开被识别成 4 指」）：
         * 之前只数食指/中指/无名指/小指，没算拇指。
         * 所以五指全张开时 fingerCount=4，被判成「伸 4 指 → 爱心」，
         * 而用户想的是「五指张开 → 散开」。
         *
         * 拇指关键点：1(CMC) 2(MCP) 3(IP) 4(TIP)
         */
        const FINGER_JOINTS = [
            [1, 2, 3, 4],       // 拇指
            [5, 6, 7, 8],       // 食指
            [9, 10, 11, 12],    // 中指
            [13, 14, 15, 16],   // 无名指
            [17, 18, 19, 20],   // 小指
        ];

        const dist2 = (a, b) => Math.hypot(lm[a].x - lm[b].x, lm[a].y - lm[b].y);

        const fingerRatio = (joints) => {
            const [mcp, pip, dip, tip] = joints;
            // 关节链总长（MCP→PIP→DIP→TIP）
            const chain = dist2(mcp, pip) + dist2(pip, dip) + dist2(dip, tip);
            // 首尾直线距离（MCP→TIP）
            const straight = dist2(mcp, tip);
            if (straight < 1e-5) return 9;
            return chain / straight;
        };

        const ratios = FINGER_JOINTS.map((j) => fingerRatio(j));

        /**
         * 严格判定（用户反馈「识别不清楚就不要乱触发，手指要摆正」）。
         *
         *  - 四指伸直：ratio < 1.25（1.18 太紧：真实手指稍弯就落进模糊带 → 永远「待确认」）
         *  - 四指弯曲：ratio > 1.50
         *  - 落在 1.25~1.50 之间 → 这一帧「不明确」，不触发任何切换
         *  - 迟滞仍保留，只在明确区内生效，避免阈值附近抖动
         */
        const FINGER_ON = 1.25;
        const FINGER_OFF = 1.50;
        const THUMB_ON = 1.15;
        const THUMB_OFF = 1.40;

        let sticky = fingerSticky[handKey];
        if (!sticky || sticky.length !== 5) {
            sticky = ratios.map((r, i) => r < (i === 0 ? THUMB_ON : FINGER_ON));
        }
        const extendedFlags = ratios.map((r, i) => {
            const onT = i === 0 ? THUMB_ON : FINGER_ON;
            const offT = i === 0 ? THUMB_OFF : FINGER_OFF;
            if (r < onT) return true;
            if (r > offT) return false;
            return sticky[i]; // 中间地带：沿用上一帧（但下面会标记不明确）
        });
        fingerSticky[handKey] = extendedFlags.slice();

        // 四指里只要有一根落在模糊带，就认为这一帧「不明确」
        const fingerAmbiguous = ratios.slice(1).some((r) => r >= FINGER_ON && r <= FINGER_OFF);

        /**
         * 抗抖：最近 5 帧中位滤波（按手分别统计）。
         * 单帧抽风会被中位数压掉；同时要求中位数占多数帧才算稳定。
         */
        const rawFour = extendedFlags.slice(1).filter(Boolean).length;
        const hist = countHistory[handKey] || (countHistory[handKey] = []);
        hist.push(rawFour);
        if (hist.length > 5) hist.shift();
        const countSorted = hist.slice().sort((a, b) => a - b);
        const fourFingerCount = countSorted[Math.floor(countSorted.length / 2)];
        /**
         * 稳定要求：至少累计 3 帧，且最近 5 帧里至少 2 帧都是同一个计数。
         * 手刚进画面时不会因为「只有 1 帧」就直接触发。
         */
        const countStable =
            hist.length >= 3 &&
            hist.filter((v) => v === fourFingerCount).length >= 2;

        const fingerCount = extendedFlags.filter(Boolean).length;

        // 保留旧的手指伸展度，用于调试显示
        const finger = (i) => Math.hypot(lm[i].x - wrist.x, lm[i].y - wrist.y) / handSize;
        const fingers = [finger(8), finger(12), finger(16), finger(20)];
        const extensionRatio = (fingers[0] + fingers[1] + fingers[2] + fingers[3]) / 4;
        const pinchRatio = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y) / handSize;

        /**
         * 左右手判定。
         *
         * MediaPipe 的 handedness 是「镜像后的标签」：
         * 摄像头画面通常被镜像显示，所以 label 'Left' 实际是用户的右手。
         * 这里提供一个开关（CONFIG.gestures.swapHands）方便用户反过来。
         */
        /**
         * 左右手判定。
         *
         * MediaPipe 的 handedness 是相对「摄像头视角」的：
         * 因为摄像头画面是镜像的，所以它返回的 'Left' 通常对应
         * 用户的右手，'Right' 对应左手。
         *
         * 但不同浏览器/设备行为可能不同，所以提供 swapHands 开关
         * 让用户在面板里自己纠正。
         */
        let side = 'unknown';
        if (handed) {
            const swap = CONFIG.gestures.swapHands === true;
            /**
             * 默认：label 'Left' → 用户左手（MediaPipe 官方文档的说法）
             * 如果用户发现反了，打开 swapHands 即可互换。
             */
            const raw = handed === 'Left' ? 'left' : 'right';
            side = swap ? (raw === 'left' ? 'right' : 'left') : raw;
        }

        // fingerCount 已在上方用「关节链长度比」算好

        /**
         * 捏合判定。
         *
         * 踩过的两个坑：
         * 1. 只看距离 → 握拳时拇指食指也贴很近，握拳被误判成捏合
         * 2. 加「食指伸直」→ 但捏合时食指本来就是弯的（要去够拇指），
         *    导致真实捏合识别不出来
         *
         * 正确的区分方式：
         *  - 握拳：所有手指都收在掌心，拇指尖靠近食指尖但**都在掌心**
         *  - 捏合：拇指和食指**伸出去**并在空中相碰
         *
         * 判据：拇指尖到手腕的距离 / 掌宽
         *  - 握拳：拇指收在掌心，距离小（< 1.0）
         *  - 捏合：拇指伸出去，距离大（> 1.1）
         */
        const thumbReach = Math.hypot(lm[4].x - wrist.x, lm[4].y - wrist.y) / handSize;

        /**
         * 拇指伸直程度（关节链比）。
         * 伸直 ≈ 1.0~1.15，蜷缩 ≈ 1.3+
         */
        const thumbChain = dist2(1, 2) + dist2(2, 3) + dist2(3, 4);
        const thumbStraight = dist2(1, 4);
        const thumbRatio = thumbStraight > 1e-5 ? thumbChain / thumbStraight : 9;

        /**
         * 捏合判定。
         *
         * 实测标定：
         *  - 真捏合：pinchRatio 0.03，thumbReach 1.01，fourFingerCount 0
         *  - 握拳：  pinchRatio 0.24，thumbReach 0.59，fourFingerCount 0
         *
         * 两者 thumbReach 差异明显（1.01 vs 0.59），
         * 但握拳时拇指也可能伸到 0.85。
         *
         * 更可靠的判据：**食指必须离开掌心**。
         * 握拳时食指收进掌心（指尖贴近手腕），
         * 捏合时食指虽然弯曲但指尖是抬起来的。
         */
        const indexTipDist = Math.hypot(lm[8].x - wrist.x, lm[8].y - wrist.y) / handSize;
        const indexLifted = indexTipDist > 0.95;   // 食指离开掌心
        const thumbOut = thumbReach > 0.75;        // 拇指伸出去

        const pinching = pinchRatio < 0.22 && indexLifted && thumbOut && fourFingerCount <= 1;

        /**
         * 拇指「横向张开」程度 —— 用来区分「五指张开」和「伸 4 指」。
         *
         * 用户要求：
         *  - 五指张开 → 散开
         *  - 伸 4 指   → 爱心
         *
         * 这两者的区别只在拇指：
         *  - 五指张开：拇指明显向外侧张开（远离食指根部）
         *  - 伸 4 指：拇指收在食指旁边
         *
         * 判据：拇指尖(4) 到食指根部(5) 的距离 / 掌宽
         */
        const thumbSpread = dist2(4, 5) / handSize;

        let gesture = null;
        if (pinching) gesture = 'PINCH';
        else if (fingerCount === 0) gesture = 'FIST';
        else if (fingerCount === 1) gesture = 'ONE';
        else if (fingerCount === 2) gesture = 'TWO';
        else if (fingerCount === 3) gesture = 'THREE';
        else if (fingerCount === 4) gesture = 'FOUR';
        else if (fingerCount >= 5) gesture = 'OPEN';

        /**
         * 「认真比划」前提（防误触）：
         *  - 手掌立着：手腕在下、手指朝上（upCos 是手腕→中指根与「上」的夹角余弦）
         *  - 手在画面中间区域，别贴在边上
         * 拿手机时手多半横着 / 贴在画面下方，过不了这关。
         */
        const upCos = -(middleMCP.y - wrist.y) / handSize;
        const inZone =
            middleMCP.x > 0.05 && middleMCP.x < 0.95 &&
            middleMCP.y > 0.03 && middleMCP.y < 0.95;
        const deliberate = upCos >= 0.30 && inZone;

        hands.push({
            lm, middleMCP, handSize, fingers, extensionRatio, pinchRatio,
            gesture, side, fingerCount, fourFingerCount, thumbSpread, thumbReach,
            fingerAmbiguous, countStable, deliberate,
        });
    }

    // 某只手离开画面：丢掉它的历史，下次进来重新累计稳定性
    for (const key of Object.keys(fingerSticky)) {
        if (!seenKeys.has(key)) {
            delete fingerSticky[key];
            delete countHistory[key];
        }
    }

    if (!hands.length) {
        fingerSticky = {};
        countHistory = {};
        STATE.hand.detected = false;
        STATE.hand.hands = 0;
        // 手离开画面：旋转交给惯性自然减速，而不是突然停
        STATE.spin.pinching = false;
        // 没手：让树自己慢慢转（main.js 的 updateRotation 会处理），不切状态
        if (!STATE.statusLocked) setStatus('未检测到手 · 树在自动旋转');
        setDebug('—');
        resetCandidate();
        return;
    }

    /**
     * 只有「认真比划」的手才算数：
     * 拿手机 / 手随便入镜 → 不算 detected，画面也不会跟着乱摆。
     */
    const deliberateHands = hands.filter((h) => h.deliberate);
    STATE.hand.detected = deliberateHands.length > 0;
    STATE.hand.hands = hands.length;

    // 手的位置驱动旋转：优先取「认真比划」里最活跃的那只手
    const pool = deliberateHands.length ? deliberateHands : hands;
    const active =
        pool.find((h) => h.gesture === 'PINCH') ||
        pool.find((h) => h.side === 'right') ||
        pool[0];

    STATE.hand.x = -(active.middleMCP.x - 0.5) * 2;
    STATE.hand.y = (active.middleMCP.y - 0.5) * 2;

    /**
     * ★ 核心交互：用「捏合距离的变化速度」控制旋转速度。
     *
     * 不是把「捏/没捏」当开关，而是取拇指食指间距 d(t) 对时间的变化率：
     *     spin = clamp(|Δd/Δt| * gain, 0, max)
     *
     * 捏得越快 → 转得越快；捏住不动 → 只剩很小的基础转速；
     * 松手后由 main.js 按惯性衰减，不会突然停。
     */
    updatePinchSpin(active);

    /**
     * 调试信息：显示手指数、形态判定结果。
     *
     * 按 D 键可以显示/隐藏，用来排查「比手指没反应」的问题：
     *  - 看 fingerCount 是不是你实际伸出的数量
     *  - 看 gesture 判定成了什么
     */
    const dbgParts = hands.map((h) => {
        const sideTxt = h.side === 'right' ? 'R' : h.side === 'left' ? 'L' : '?';
        return `${sideTxt}${h.fingerCount}指[${h.gesture}]`;
    });
    setDebug(
        `${dbgParts.join(' ')} · 拇张${(active.thumbSpread ?? 0).toFixed(2)} · pinch ${active.pinchRatio.toFixed(2)} · ` +
        `f ${active.fingers.map((n) => n.toFixed(2)).join('/')} · shape ${STATE.shape} · ` +
        `${active.deliberate ? '正' : '斜'}${active.countStable ? '稳' : '晃'}${active.fingerAmbiguous ? '糊' : ''}`
    );

    const wanted = decideMode(hands);
    const now = performance.now();

    /**
     * 防误触的最后一道关：
     *  - wanted === null → 手型不明确 / 没摆正 / 拿手机 → 保持现状，不触发任何切换
     *  - 已经处于该形态 → 不用重复切
     *  - 其它切换必须「连续 confirmFrames 帧一致」+「稳住 confirmHoldMs 毫秒」
     *  - 退出 FOCUS（松手收回照片）不需要长按，立刻响应
     */
    let holding = false;
    if (wanted === 'FOCUS' && !alreadyApplied('FOCUS') && now >= focusCooldownUntil) {
        // 捏合瞬间就放照片：不走 confirm 流程，当帧生效
        applyMode('FOCUS');
        resetCandidate();
    } else if (wanted === null || alreadyApplied(wanted)) {
        resetCandidate();
    } else if (wanted === 'FOCUS' && now < focusCooldownUntil) {
        resetCandidate();
    } else {
        if (wanted === candidateMode) candidateFrames++;
        else {
            candidateMode = wanted;
            candidateFrames = 1;
            candidateSince = now;
        }

        const needHold = wanted !== 'EXIT_FOCUS';
        const heldMs = now - candidateSince;
        const ready =
            candidateFrames >= CONFIG.gestures.confirmFrames &&
            (!needHold || heldMs >= CONFIG.gestures.confirmHoldMs);

        if (ready) {
            applyMode(wanted);
            resetCandidate();
        } else {
            holding = needHold;
        }
    }

    /**
     * 更新摄像头预览上的手势角标。
     *
     * 角标跟着「判定逻辑」走：不明确 / 没摆正 → 待确认；
     * 正在攒确认时间 → 后面带一个「…」；确认完 → 高亮。
     */
    updateHandBadge(hands, active, holding);

    // 自动播放/手动选形态时状态条有自己的文案，别被手势覆盖
    if (!STATE.statusLocked) setStatus(MODE_LABEL[STATE.mode] ?? STATE.mode);
}

/** 更新摄像头预览上的手势角标 */
function updateHandBadge(hands, active, holding = false) {
    const el = document.getElementById('hand-badge');
    if (!el) return;

    if (!hands.length) {
        el.textContent = '无手';
        el.className = 'none';
        return;
    }

    const h = active || hands[0];

    /**
     * 手型不明确 / 没摆正 / 还不稳 → 不报成任何手势，避免「显示了却不动」的误会。
     * 例外：捏合（瞬间放照片）和握拳（只看计数稳定）放宽，不然老是「待确认」。
     */
    const pinchGesture = h.gesture === 'PINCH';
    const fistReady = h.fourFingerCount <= 1 && h.countStable;
    if (!pinchGesture && !(h.deliberate && (fistReady || (h.countStable && !h.fingerAmbiguous)))) {
        el.textContent = '✋ 待确认';
        el.className = '';
        return;
    }

    /**
     * 显示逻辑要和判定逻辑一致：
     *  - 捏合 → 🤏 捏合
     *  - 五指大张（四指全伸 + 拇指横向张开）→ 🖐 5指
     *  - 其余按「不含拇指的四指计数」显示，
     *    因为用户比 4 指时拇指也伸着，但用户认为那是 4 指
     */
    let icon = '🖐';
    let label = '';
    let canSwitch = false;

    if (h.gesture === 'PINCH') {
        icon = '🤏';
        label = '捏合';
    } else if (h.fourFingerCount <= 1) {
        // 握拳只看「四指计数稳定」（去掉拇指/模糊带限制，握紧就能认）
        icon = '✊';
        label = '握拳';
    } else {
        const fc = h.fourFingerCount;
        // 和 decideMode 用同一套判定
        const isScatter = fc === 4 && (h.thumbReach ?? 0) > 0.80;

        if (isScatter) {
            icon = '🖐';
            label = '5指 散开';
        } else if (fc >= 2) {
            const icons = { 2: '✌', 3: '🤟', 4: '🖖' };
            icon = icons[fc] ?? '🖐';
            label = `${fc}指`;
            canSwitch = true;
        } else {
            icon = '🖐';
            label = '张开';
        }
    }

    el.textContent = holding ? `${icon} ${label}…` : `${icon} ${label}`;
    el.className = canSwitch && !holding ? 'active' : '';
}

function resetCandidate() {
    candidateMode = null;
    candidateFrames = 0;
    candidateSince = 0;
}

/** 当前形态已经是这个结论 → 不用再切（也不会重复触发） */
function alreadyApplied(mode) {
    if (mode === 'EXIT_FOCUS') return false;
    if (mode === 'FOCUS') return STATE.mode === 'FOCUS';
    if (mode === 'SCATTER') return STATE.mode === 'SCATTER' && STATE.shape === 4;
    if (mode === 'TREE') return STATE.mode === 'TREE' && STATE.shape === 0;
    if (typeof mode === 'string' && mode.startsWith('SHAPE')) {
        return STATE.shape === SHAPE_BY_GESTURE[mode] && STATE.mode !== 'FOCUS';
    }
    return false;
}

/**
 * 决定目标形态。
 *
 * 按你的要求合并了「散开」和「满天」：
 *   握拳 → TREE（聚成圣诞树）
 *   张手 → SCATTER（整个屏幕铺满星尘，单手双手都一样）
 *   捏合 → FOCUS（放大看照片，优先级最高）
 *
 * 优先级：FOCUS > TREE（握拳）> SCATTER（张手）
 * 握拳优先于张手，因为握拳是「收回」动作，要能压过张开。
 */
/**
 * 决定目标形态 —— 左手管照片，右手管形态。
 *
 *   左手捏合 → 放大照片（不松手也一直放大）
 *   右手握拳 → 聚成圣诞树
 *   右手五指张开 → 散开
 *   右手伸 1/2/3/4 指 → 树/星光云/花环/爱心
 *
 * 左右手识别不稳时的兜底：
 * 如果所有手都是 side='unknown'（MediaPipe 没给标签），
 * 就退化成「任意手」模式，保证功能不失效。
 */
function decideMode(hands) {
    if (!hands.length) {
        // 手离开画面 → 如果在看照片，照片收回；否则保持现状（返回 null 不触发切换）
        return STATE.mode === 'FOCUS' ? 'EXIT_FOCUS' : null;
    }

    /** 手指数要稳定、单根手指不能在模糊带里（普通形态用） */
    const clear = (h) => h.countStable && !h.fingerAmbiguous;

    /**
     * ---------- 左手捏合 → 看照片 ----------
     *
     * 「捏合瞬间」就放照片：不查 eligible / clear，不等 confirmFrames / confirmHoldMs。
     * 捏合本身已有严格判据（pinchRatio<0.22 + 食指抬起 + 拇指伸出）。
     * 只在左手捏合时触发；如果左右手标签不可用，任意手捏合都算。
     */
    // 只认左手捏合（用户要求：「用左手识别」；左右反了就点「左右互换」）
    const pinchHand = hands.find((h) => h.side === 'left' && h.gesture === 'PINCH');
    if (pinchHand) return 'FOCUS';

    /**
     * 防误触：只考虑「认真比划」的手（手掌立着 + 在画面中间）。
     * 拿手机、手随便一放 → 不参与判定。
     */
    const eligible = hands.filter((h) => h.deliberate);
    if (!eligible.length) {
        return STATE.mode === 'FOCUS' ? 'EXIT_FOCUS' : null;
    }

    const rightHands = eligible.filter((h) => h.side === 'right');

    /**
     * ---------- 右手判断形态（只认右手，不和左手打架） ----------
     */
    const h = rightHands.length ? rightHands[0] : null;

    let result = null;
    if (h) {
        const fc = h.fourFingerCount;
        if (fc <= 1) {
            /**
             * 握拳（0 指）→ 聚成圣诞树。
             * 只要求「四指计数稳定」——不再要求拇指收进、也不再要求无模糊带：
             * 用户反馈「老是握紧了还没识别到」。1 指也归到 TREE（不要 1 指）。
             */
            if (h.countStable) result = 'TREE';
        } else if (clear(h)) {
            // 五指张开 → 散开（四指全伸 + 拇指伸出）
            if (fc === 4 && h.thumbReach > 0.80) result = 'SCATTER';
            // 伸 2~4 指 → 切图形（1 指已取消）
            else if (fc >= 2 && fc <= 4) result = `SHAPE${fc}`;
        }
    }

    if (result) return result;

    /**
     * 没有捏合、也没有明确的形态手势 → 如果在看照片，就退出（照片收回）。
     *
     * 用户反馈「左手捏合才放图片，松手应该收回去」。
     * 之前捏合松开后 STATE.mode 还是 FOCUS，照片一直放大不回来；
     * 再捏合也还是同一张（因为已在 FOCUS 里，applyMode 直接 return）。
     *
     * 现在：松手 → EXIT_FOCUS → 照片回到树上；
     * 下一次捏合 → setMode('FOCUS') → 顺序换下一张。
     */
    if (STATE.mode === 'FOCUS') return 'EXIT_FOCUS';

    // 没有明确手势：返回 null，保持当前形态不变（避免误触发）
    return null;
}

/** 手势代号 → 形态索引 */
const SHAPE_BY_GESTURE = { SHAPE1: 0, SHAPE2: 1, SHAPE3: 2, SHAPE4: 3 };
/**
 * 应用手势判定结果。
 *
 * 重构要点（修「图形跟散开卡住」）：
 * 之前 SHAPE2（星光云）和 SCATTER（散开）都设成 STATE.mode='SCATTER'，
 * 导致「散开」和「星光云」无法区分，切过去就卡住回不来。
 *
 * 现在用 STATE.shape 作为唯一真相：
 *   0 = 圣诞树（mode=TREE）
 *   1 = 星光云（mode=SCATTER，但 shape=1）
 *   2 = 圣诞花环
 *   3 = 爱心
 *   4 = 散开（mode=SCATTER，shape=4）
 *
 * 这样每个形态都有独立的 shape 值，不会互相覆盖。
 */
function applyMode(mode) {
    // ---------- 形态切换：SHAPE1..SHAPE4 ----------
    if (typeof mode === 'string' && mode.startsWith('SHAPE')) {
        const shape = SHAPE_BY_GESTURE[mode];
        if (shape === undefined) return;

        // 只有 shape 真的变了才动作
        if (STATE.shape === shape && STATE.mode !== 'FOCUS') return;

        STATE.shape = shape;
        STATE.focusTarget = null;
        setStateMode(shape === 0 ? 'TREE' : 'SCATTER');
        shapeSink(shape);
        return;
    }

    // ---------- 散开 ----------
    if (mode === 'SCATTER') {
        // 散开用 shape=4 表示，和星光云（shape=1）区分
        if (STATE.shape === 4 && STATE.mode === 'SCATTER' && !STATE.focusTarget) return;
        STATE.shape = 4;
        STATE.focusTarget = null;
        setStateMode('SCATTER');
        shapeSink(4);
        return;
    }

    // ---------- 聚成树 ----------
    if (mode === 'TREE') {
        if (STATE.shape === 0 && STATE.mode === 'TREE') return;
        STATE.shape = 0;
        STATE.focusTarget = null;
        setStateMode('TREE');
        shapeSink(0);
        return;
    }

    // ---------- 看照片 ----------
    if (mode === 'FOCUS') {
        if (STATE.mode === 'FOCUS' && STATE.focusTarget) return;
        // 没照片时 setMode 返回 false：冷却一段时间再试，别反复刷提示
        if (!setMode('FOCUS')) focusCooldownUntil = performance.now() + 2500;
        return;
    }

    // ---------- 松手 → 照片收回 ----------
    if (mode === 'EXIT_FOCUS') {
        if (STATE.mode !== 'FOCUS') return;
        STATE.focusTarget = null;
        // 回到之前的形态（shape 0 = 树，其他 = 散开态）
        setStateMode(STATE.shape === 0 ? 'TREE' : 'SCATTER');
        return;
    }
}

/** 由 ui.js 注入：手势切形态时同步底部按钮高亮 */
let shapeSink = () => {};
export function bindShapeSink(fn) {
    shapeSink = fn;
}

/* ============================================================
 * 捏合速度 → 旋转速度（核心交互）
 * ============================================================ */

/** main.js 注入的旋转速度回调 */
let spinSink = null;
export function bindSpinControl(fn) {
    spinSink = fn;
}

/** main.js 注入的照片捏合速度回调（FOCUS 状态下驱动照片放大/旋转） */
let photoPinchSink = null;
export function bindPhotoPinch(fn) {
    photoPinchSink = fn;
}

let lastPinchDist = 0;
let lastPinchAt = 0;
let smoothedSpin = 0;
let pinchActive = false;

/**
 * 根据拇指食指间距的变化率算旋转速度。
 *
 * @param {{pinchRatio:number}} hand 当前手
 *
 * 细节：
 *  - 用 pinchRatio（相对手掌长）而不是像素距离，手离远近都不影响
 *  - 除以 dt 得到「每秒变化量」，再乘灵敏度
 *  - 变化率低于 deadZone 视为手抖，保留基础转速
 *  - 指数平滑（pinchSpinSmooth）避免摄像头抖动导致忽快忽慢
 *  - 捏合消失超过 180ms 就清零，防止旧值一直带着转
 */
function updatePinchSpin(hand) {
    const g = CONFIG.gestures;
    const now = performance.now();
    const dist = hand.pinchRatio;

    // 拿手机时拇指食指可能贴着手机 → 没摆正的手不算捏合，不带动旋转
    const isPinching = hand.deliberate && hand.gesture === 'PINCH';

    if (!isPinching) {
        // 松手：交给 main.js 的惯性衰减，这里只标记状态
        pinchActive = false;
        lastPinchDist = dist;
        lastPinchAt = 0;      // 置 0，下次进入捏合会重新建立基准
        STATE.spin.pinching = false;
        return;
    }

    // 刚进入捏合：只记录基准，不产生速度
    if (!pinchActive || lastPinchAt === 0) {
        pinchActive = true;
        lastPinchDist = dist;
        lastPinchAt = now;
        STATE.spin.pinching = true;
        return;
    }

    const dt = (now - lastPinchAt) / 1000;
    if (dt <= 0.001) return;
    // 摄像头掉帧时 dt 会很大，钳一下避免速度爆表
    const clampedDt = Math.min(dt, 0.25);

    // 距离变化率（每秒）
    const rate = Math.abs(dist - lastPinchDist) / clampedDt;

    lastPinchDist = dist;
    lastPinchAt = now;
    STATE.spin.pinching = true;

    // 低于死区：视为手抖，只给基础转速
    let target = g.pinchSpinIdle;
    if (rate > g.pinchDeadZone) {
        target = Math.min(g.pinchSpinMax, rate * g.pinchSpinGain + g.pinchSpinIdle);
    }

    // 指数平滑：让速度变化连续，不会一顿一顿
    smoothedSpin += (target - smoothedSpin) * g.pinchSpinSmooth;

    STATE.spin.velocity = smoothedSpin;
    emitSpin();

    /**
     * 照片捏合：FOCUS 状态下，把「变化率」也传给照片系统。
     * 照片用它决定放大倍率、旋转速度、颜色变化速度 —— 捏得越快越夸张。
     */
    if (photoPinchSink && STATE.mode === 'FOCUS') {
        photoPinchSink(rate);
    }
}

function emitSpin() {
    if (spinSink) spinSink(STATE.spin.velocity);
}

/** 手势丢失保护：一段时间没有识别结果就把速度交给惯性。 */
export function resetSpinControl() {
    pinchActive = false;
    smoothedSpin = 0;
    lastPinchAt = 0;
    STATE.spin.velocity = 0;
    STATE.spin.pinching = false;
    emitSpin();
}

/** 调试/测试用：只清平滑值，不清 STATE（方便验证速度曲线）。 */
export function _resetSpinSmoothing() {
    smoothedSpin = 0;
    lastPinchAt = 0;
    lastPinchDist = 0;
    pinchActive = false;
}
