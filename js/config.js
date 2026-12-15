/**
 * 全局配置与运行时状态。
 * 想调效果基本只改这一个文件就够了。
 */

export const CONFIG = {
    colors: {
        bg: 0x04070f,            // 深邃午夜蓝黑
        fog: 0x04070f,
        gold: 0xffd166,          // 香槟金
        warmGold: 0xffb347,
        leafDark: 0x0d5a24,      // 深松绿
        leafMid: 0x27b34d,       // 中绿
        leafLight: 0x7dffa0,     // 亮绿（受光面）
        snow: 0xffffff,
        // 碎彩：绿为主 + 红金蓝粉白点缀（参考视频里是彩色颗粒混在一起的）
        confetti: [0xff2d3a, 0xffd166, 0x2f8bff, 0xff7ab8, 0xffffff, 0x5fd97a],
        // 挂饰配色：红 / 金 / 蓝 / 粉 / 银
        ornaments: [0xff2d3a, 0xffd166, 0x2f8bff, 0xff7ab8, 0xdfe9f5],
    },

    /**
     * 树色主题。每个主题定义三层绿色（这里叫 leaf，实际是树身主色）、
     * 碎彩点缀、挂球配色、地面光晕。
     *
     * 切换只改 instanceColor，不重建几何体，所以是瞬时的。
     */
    themes: {
        green: {
            label: '经典绿',
            swatch: '#27b34d',
            gain: 1.0,
            leafDark: 0x0d5a24,
            leafMid: 0x27b34d,
            leafLight: 0x7dffa0,
            confetti: [0xff2d3a, 0xffd166, 0x2f8bff, 0xff7ab8, 0xffffff, 0x5fd97a],
            ornaments: [0xff2d3a, 0xffd166, 0x2f8bff, 0xff7ab8, 0xdfe9f5],
            ground: 0x6fd08a,
            light: 0xffc93c,
        },
        white: {
            label: '雪白',
            swatch: '#e8f2ff',
            gain: 0.92,
            leafDark: 0x2b3f57,
            leafMid: 0xa8c6e0,
            leafLight: 0xffffff,
            confetti: [0x8fd0ff, 0xffd166, 0xff7ab8, 0xffffff],
            ornaments: [0xffd166, 0x2f8bff, 0xff2d3a, 0xffffff],
            ground: 0x9fc8e8,
            light: 0xfff0c0,
        },
        red: {
            label: '圣诞红',
            swatch: '#d42633',
            gain: 1.5,           // 红色亮度感知低，需要提亮
            leafDark: 0x4a0509,
            leafMid: 0xd42432,
            leafLight: 0xff8a8a,
            confetti: [0xffd166, 0xffffff, 0x2f9b47, 0xffe9a8],
            ornaments: [0xffd166, 0xffffff, 0x2f9b47, 0xffe9a8],
            ground: 0xd85a5a,
            light: 0xffd166,
        },
        gold: {
            label: '香槟金',
            swatch: '#e0b64a',
            gain: 1.3,
            leafDark: 0x4a3208,
            leafMid: 0xe0b64a,
            leafLight: 0xfff0c0,
            confetti: [0xffffff, 0xff2d3a, 0x2f9b47, 0xffb347],
            ornaments: [0xff2d3a, 0x2f9b47, 0xffffff, 0x2f8bff],
            ground: 0xd4af37,
            light: 0xfff0b0,
        },
        blue: {
            label: '冰蓝',
            swatch: '#3f8fdd',
            gain: 1.45,          // 蓝色亮度感知最低
            leafDark: 0x07203f,
            leafMid: 0x3f8fdd,
            leafLight: 0xb8e8ff,
            confetti: [0xffffff, 0xffd166, 0xff7ab8, 0x8fd0ff],
            ornaments: [0xffd166, 0xffffff, 0xff7ab8, 0x8fd0ff],
            ground: 0x5aa8e8,
            light: 0xbfe8ff,
        },
        pink: {
            label: '樱花粉',
            swatch: '#e86aa8',
            gain: 1.3,
            leafDark: 0x5a0f35,
            leafMid: 0xe86aa8,
            leafLight: 0xffd0e8,
            confetti: [0xff8fc0, 0xffd166, 0x2f8bff, 0xffb8d8],
            ornaments: [0xffd166, 0xffffff, 0x2f8bff, 0xffb8d8],
            ground: 0xe88ab8,
            light: 0xffd0e8,
        },
    },

    activeTheme: 'green',

    /**
     * 画质档位。树叶是「星尘颗粒」—— 靠数量堆出颗粒感，不靠单个粒子大小。
     * 运行时 perf.js 还会根据真实帧率继续往下调。
     */
    quality: {
        high:   { foliage: 26000, lights: 760, ornaments: 130, dust: 1400, snow: 1100, pixelRatio: 2,   bloom: true },
        medium: { foliage: 14000, lights: 520, ornaments: 100, dust: 800,  snow: 650,  pixelRatio: 1.5, bloom: true },
        low:    { foliage: 6000,  lights: 300, ornaments: 70,  dust: 400,  snow: 320,  pixelRatio: 1,   bloom: false },
    },

    particles: {
        // 各层数量由 applyQuality() 在启动时按设备填入
        treeHeight: 24,
        treeRadius: 8,
        leafSize: 0.075,         // ★ 极小颗粒：0.42 是"块"，0.11 是"点"，0.075 才是"尘"
        lightSize: 0.20,         // 灯带小球尺寸
        spiralTurns: 7,          // 灯带绕树圈数
    },

    render: {
        // pixelRatio 同样由 applyQuality() 填入
        maxPixelRatio: 2,
    },

    bloom: {
        strength: 0.28,          // 别太糊：树叶本身是自发光，Bloom 只需要一点点溢出
        radius: 0.4,
        threshold: 0.82,         // 阈值高一些，只有最亮的部分才泛光
    },

    camera: {
        z: 50,
        minDistance: 15,
        maxDistance: 120,
        /** 取景适配：竖屏按宽度算、横屏按高度算，取更"退"的那个 */
        fitWidth: 26,
        fitHeight: 38,
        minFov: 30,
        maxFov: 64,
    },

    photos: {
        maxCount: 120,
        ringRadius: 13,          // 气泡绕树半径
        ringTurns: 2.5,          // 气泡沿高度绕几圈
        bobAmplitude: 0.55,      // 上下浮动幅度
        bobSpeed: 0.7,
        orbitSpeed: 0.06,        // 气泡自身缓慢绕树转
        focusFill: 0.55,         // 放大后占画面短边比例
        autoIntervalMs: 4000,    // 自动播放间隔
        placeholderCount: 6,
        bubble: {
            detailLimit: 40,     // 照片多于这个数就省掉阴影贴图，省内存
        },
    },

    gestures: {
        fistExtensionRatio: 1.5, // 低于此值 → 握拳
        openExtensionRatio: 1.75,// 高于此值 → 张开
        pinchRatio: 0.35,        // 拇指食指指尖距离（相对手掌长）
        pointExtension: 1.45,    // 食指伸出阈值（"指"手势也当捏合）
        minHandSize: 0.02,
        confirmFrames: 3,        // 防抖：连续 N 次同结果才切状态（约 150–200ms）
        detectFps: 18,           // 手势识别限频（每秒最多这么多次）
        handRotateGain: 3.2,     // 手左右移动 → 旋转的跟随速度
        handTiltGain: 2.4,       // 手上下移动 → 俯仰
    },

    perf: {
        targetFps: 55,
        downgradeBelow: 45,      // 连续低于这个帧率就降档
        sampleMs: 2000,
        maxDowngrades: 3,
    },

    music: {
        volume: 0.22,            // 轻音乐当背景，默认音量别大
        folder: './audio/',      // 有 mp3 就优先用（见 使用说明）
        tracks: [
            { id: 'jingle', name: 'Jingle Bells', file: 'jingle-bells.mp3' },
            { id: 'silent', name: 'Silent Night', file: 'silent-night.mp3' },
            { id: 'wewish', name: 'We Wish You a Merry Christmas', file: 'we-wish-you.mp3' },
        ],
    },

    preload: {
        manifest: './images/manifest.json',
        // 没有任何本地照片时的兜底示例图（离线会静默失败，改用程序化占位图）
        fallbackImages: [
            'https://images.unsplash.com/photo-1543589077-47d81606c1bf?q=80&w=600',
            'https://images.unsplash.com/photo-1576919228236-a097c32a5cd4?q=80&w=600',
            'https://images.unsplash.com/photo-1512389142860-9c449e58a543?q=80&w=600',
        ],
    },
};

/**
 * 运行时状态，模块之间共享读写。
 * mode: TREE 聚成树 | SCATTER 单手炸开 | BURST 双手满天 | FOCUS 看照片
 */
export const STATE = {
    mode: 'TREE',
    modeVersion: 0,               // 每次切形态 +1，粒子据此判断要不要重算
    focusTarget: null,
    hand: { detected: false, x: 0, y: 0, hands: 0 },
    rotation: { x: 0, y: 0 },
    userControllingCamera: false,
    started: false,               // 是否已点过「开始」
    statusLocked: false,          // 自动播放等场景锁定状态条文案
    theme: 'green',               // 当前树色主题
};

/** 取当前主题对象（找不到就退回经典绿）。 */
export function currentTheme() {
    return CONFIG.themes[STATE.theme] || CONFIG.themes.green;
}

/** 主题名列表，给 UI 生成按钮用。 */
export function themeNames() {
    return Object.keys(CONFIG.themes);
}

/** 切换形态的唯一入口（粒子据此知道要重新排布）。 */
export function setStateMode(mode) {
    if (STATE.mode === mode) return false;
    STATE.mode = mode;
    STATE.modeVersion++;
    return true;
}

/**
 * 按设备能力挑一档画质，并把结果写回 CONFIG.particles。
 * 想强制某一档可以加 URL 参数：?quality=high|medium|low
 */
export function applyQuality(forcedTier) {
    const forced = forcedTier ?? new URLSearchParams(location.search).get('quality');
    // 必须用 hasOwnProperty：CONFIG.quality 是普通对象字面量，?quality=toString
    // 之类会顺着原型链取到函数，最终 setPixelRatio(NaN) 把画布尺寸变成 0。
    const valid = forced !== null && Object.prototype.hasOwnProperty.call(CONFIG.quality, forced);
    const tier = valid ? forced : detectTier();

    const { foliage, lights, ornaments, dust, snow, pixelRatio, bloom } = CONFIG.quality[tier];
    Object.assign(CONFIG.particles, { foliage, lights, ornaments, dust, snow });
    Object.assign(CONFIG.render, { pixelRatio, bloom });
    CONFIG.activeQuality = tier;

    return tier;
}
function detectTier() {
    const isTouch = window.matchMedia?.('(pointer: coarse)').matches;
    const cores = navigator.hardwareConcurrency || 4;
    const narrow = Math.min(window.innerWidth, window.innerHeight) < 500;

    if (isTouch && (narrow || cores <= 4)) return 'low';
    if (isTouch || cores <= 4) return 'medium';
    return 'high';
}

/** 运行时降档：perf.js 调它（只降不升，避免反复抖动）。 */
export function downgradeQuality() {
    const order = ['high', 'medium', 'low'];
    const idx = order.indexOf(CONFIG.activeQuality);
    if (idx < 0 || idx >= order.length - 1) return null;
    const next = order[idx + 1];
    const { foliage, lights, ornaments, dust, snow, pixelRatio, bloom } = CONFIG.quality[next];
    Object.assign(CONFIG.particles, { foliage, lights, ornaments, dust, snow });
    Object.assign(CONFIG.render, { pixelRatio, bloom });
    CONFIG.activeQuality = next;
    return next;
}
