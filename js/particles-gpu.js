/**
 * GPU 粒子系统：树身星尘 / 金色螺旋 / 挂球 / 微尘，全部由一个着色器驱动。
 *
 * 为什么这么做：
 *  - 旧实现每帧在 JS 里遍历几万粒子算矩阵，12000 个就要 9.7ms/帧，根本开不大
 *  - 现在位置、闪烁、漂移、形态过渡全部在顶点着色器里算，
 *    CPU 每帧只更新 uMode / uTime / uRotate 几个 uniform，可以轻松跑 4 万粒子
 *
 * 形态过渡（TREE ↔ SCATTER ↔ BURST）用 uMorph 插值：
 *  0 = 完全聚成树，1 = 完全散开，在 shader 里对两个位置做 mix，
 *  所以过渡是连续的、有惯性的，不会「啪」地跳过去。
 */
import * as THREE from 'three';
import { CONFIG, STATE, currentTheme } from './config.js';

/** 形态目标值：TREE=0，SCATTER≈0.62，BURST=1 */
export const MORPH_TARGET = { TREE: 0, SCATTER: 0.62, BURST: 1 };

const vertexShader = /* glsl */ `
    attribute vec3 aTree;       // 聚成树时的位置
    attribute vec3 aScatter;    // 散开时的位置
    attribute vec3 aBurst;      // 满天时的位置
    attribute vec3 aColor;      // 基础颜色
    attribute vec3 aColor2;     // 渐变色（和 aColor 之间随机混合）
    attribute vec3 aParams;     // x=尺寸 y=闪烁频率 z=相位

    uniform float uTime;
    uniform float uMorph;       // 0=树 1=满天
    uniform float uRotate;      // 整体自转角
    uniform float uSize;        // 全局尺寸系数
    uniform float uDpr;
    uniform float uPixelRatio;
    uniform vec3  uDrift;       // 轻微漂浮强度

    varying vec3  vColor;
    varying float vAlpha;

    void main() {
        // ---- 位置：三个目标之间插值 ----
        vec3 pTree = aTree;
        vec3 pOut;

        if (uMorph < 0.62) {
            // 树 → 散开
            float k = uMorph / 0.62;
            k = smoothstep(0.0, 1.0, k);
            pOut = mix(pTree, aScatter, k);
        } else {
            // 散开 → 满天
            float k = (uMorph - 0.62) / 0.38;
            k = smoothstep(0.0, 1.0, k);
            pOut = mix(aScatter, aBurst, k);
        }

        // ---- 整棵树自转 ----
        float c = cos(uRotate);
        float s = sin(uRotate);
        pOut.xz = mat2(c, -s, s, c) * pOut.xz;

        // ---- 漂浮 / 呼吸：每颗粒子按自己的相位轻微游动 ----
        float ph = aParams.z;
        pOut += vec3(
            sin(uTime * 0.7 + ph) * uDrift.x,
            sin(uTime * 0.9 + ph * 1.7) * uDrift.y,
            cos(uTime * 0.8 + ph * 1.3) * uDrift.z
        );

        vec4 mv = modelViewMatrix * vec4(pOut, 1.0);
        gl_Position = projectionMatrix * mv;

        // ---- 闪烁：每颗粒子独立频率，明暗呼吸 ----
        float twinkle = 0.62 + 0.38 * sin(uTime * aParams.y + ph);

        // ---- 颜色：主色与副色随机混合，再乘闪烁 ----
        float mixK = fract(ph * 0.159);
        vColor = mix(aColor, aColor2, mixK) * twinkle;

        // ---- 尺寸：按距离衰减，保持近大远小 ----
        // 散开时粒子离相机更近、更分散，需要放大才能维持视觉密度
        float size = aParams.x * uSize * uPixelRatio * mix(1.0, 1.55, uMorph);
        gl_PointSize = size * (620.0 / max(1.0, -mv.z));
        gl_PointSize = clamp(gl_PointSize, 1.2, 30.0);

        // ---- 透明度：散开时略微变淡，营造星云感 ----
        vAlpha = mix(1.0, 0.85, uMorph) * (0.55 + 0.45 * twinkle);
    }
`;

const fragmentShader = /* glsl */ `
    varying vec3  vColor;
    varying float vAlpha;

    void main() {
        // 圆点 + 中心亮、边缘柔和衰减（比纯圆更像发光星尘）
        vec2 uv = gl_PointCoord - vec2(0.5);
        float d = length(uv);
        if (d > 0.5) discard;

        // 核心亮 + 外圈光晕
        float core = smoothstep(0.5, 0.0, d);
        float glow = pow(core, 2.2);
        float alpha = glow * vAlpha;

        gl_FragColor = vec4(vColor * (0.65 + 1.35 * core), alpha);
    }
`;

/** 各层粒子的生成器注册表 */
const layers = [];

/**
 * 创建一个粒子层。
 * @param {object} opts
 * @param {number} opts.count 数量
 * @param {string} opts.kind 'foliage' | 'lights' | 'dust'
 * @param {Function} opts.colorFn (theme, rnd) => [THREE.Color, THREE.Color]
 */
function createLayer({ count, kind, colorFn }) {
    const geometry = new THREE.BufferGeometry();

    const aTree = new Float32Array(count * 3);
    const aScatter = new Float32Array(count * 3);
    const aBurst = new Float32Array(count * 3);
    const aColor = new Float32Array(count * 3);
    const aColor2 = new Float32Array(count * 3);
    const aParams = new Float32Array(count * 3);
    const positions = new Float32Array(count * 3); // 占位，让 three 算包围球

    const theme = currentTheme();
    const h = CONFIG.particles.treeHeight;
    const R = CONFIG.particles.treeRadius;

    const colorA = new THREE.Color();
    const colorB = new THREE.Color();

    for (let i = 0; i < count; i++) {
        const i3 = i * 3;

        // ---------- 树形位置 ----------
        if (kind === 'lights') {
            /**
             * 金色螺旋：从树底一直盘到树顶。
             *
             * 让 i 沿螺旋「弧长」均匀分布，而不是沿高度均匀 ——
             * 否则底部圈大、顶部圈小，粒子密度会不一致，螺旋看起来会断。
             *
             * 做法：把总弧长归一化后取点，再用 sqrt 补偿半径变化。
             */
            const idx = i / Math.max(1, count - 1);
            // t 沿弧长推进（sqrt 让底部慢一点、顶部快一点，密度才均匀）
            const t = Math.sqrt(idx) * CONFIG.particles.spiralTopT;
            const y = t * h - h / 2;
            const rMax = Math.max(R * (1.0 - t), 0.5);
            const angle = t * CONFIG.particles.spiralTurns * Math.PI * 2;

            // 少量粒子脱离光带向周围扩散，形成金色光雾
            const stray = Math.random() < 0.15 ? 1.0 + Math.random() * 0.6 : 1.0;
            // 沿螺旋的细碎抖动：让它像「粒子流」而不是一条实线
            const jitterY = (Math.random() - 0.5) * 0.3;
            const jitterR = (Math.random() - 0.5) * 0.18;

            aTree[i3] = Math.cos(angle) * (rMax * 1.15 * stray + jitterR);
            aTree[i3 + 1] = y + jitterY;
            aTree[i3 + 2] = Math.sin(angle) * (rMax * 1.15 * stray + jitterR);
        } else {
            /**
             * 树身星尘：按锥体体积分布，保证「内部也有粒子」而不是空壳。
             *
             * 用 u^(1/3) 之类的做法会让密度太偏底部，所以这里用：
             *   t = u^0.8   （高度，偏底部但上部够用）
             *   r = R(1-t) * sqrt(v)  （sqrt 让截面内均匀，而不是挤在外圈）
             */
            const u = Math.random();
            const t = Math.pow(u, 0.8);
            const y = t * h - h / 2;
            const rMax = R * (1.0 - t);

            // sqrt 分布 → 圆截面内均匀，树体内部才有粒子
            const r = rMax * Math.sqrt(Math.random());
            const angle = Math.random() * Math.PI * 2;

            // 顶部收窄时避免挤成一束
            const yJitter = (Math.random() - 0.5) * (0.5 + t * 0.8);

            aTree[i3] = Math.cos(angle) * r;
            aTree[i3 + 1] = y + yJitter;
            aTree[i3 + 2] = Math.sin(angle) * r;
        }

        // ---------- 散开位置（星云壳层） ----------
        {
            const rad = 11 + Math.random() * 13;
            const theta = Math.random() * Math.PI * 2;
            const phi = Math.acos(2 * Math.random() - 1);
            aScatter[i3] = rad * Math.sin(phi) * Math.cos(theta);
            aScatter[i3 + 1] = rad * Math.sin(phi) * Math.sin(theta) * 0.8;
            aScatter[i3 + 2] = rad * Math.cos(phi);
        }

        // ---------- 满天位置（更大的球壳） ----------
        {
            const rad = 22 + Math.random() * 34;
            const theta = Math.random() * Math.PI * 2;
            const phi = Math.acos(2 * Math.random() - 1);
            aBurst[i3] = rad * Math.sin(phi) * Math.cos(theta);
            aBurst[i3 + 1] = rad * Math.sin(phi) * Math.sin(theta) * 0.85;
            aBurst[i3 + 2] = rad * Math.cos(phi);
        }

        // ---------- 颜色 ----------
        colorFn(theme, colorA, colorB, t01(aTree[i3 + 1], h));
        aColor[i3] = colorA.r;
        aColor[i3 + 1] = colorA.g;
        aColor[i3 + 2] = colorA.b;
        aColor2[i3] = colorB.r;
        aColor2[i3 + 1] = colorB.g;
        aColor2[i3 + 2] = colorB.b;

        // ---------- 尺寸 / 闪烁频率 / 相位 ----------
        if (kind === 'lights') {
            // 灯带粒子比树身大，但别大到糊成一片
            aParams[i3] = CONFIG.particles.lightSize * (0.85 + Math.random() * 0.4);
            aParams[i3 + 1] = 2.4 + Math.random() * 2.6;   // 灯带闪得快
        } else if (kind === 'dust') {
            aParams[i3] = CONFIG.particles.leafSize * (0.35 + Math.random() * 0.5);
            aParams[i3 + 1] = 1.2 + Math.random() * 1.8;
        } else {
            // 树身粒子尺寸差异明显（0.45x ~ 1.6x）
            aParams[i3] = CONFIG.particles.leafSize * (0.45 + Math.random() * 1.15);
            aParams[i3 + 1] = 0.8 + Math.random() * 2.4;
        }
        aParams[i3 + 2] = Math.random() * Math.PI * 2;
    }

    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aTree', new THREE.BufferAttribute(aTree, 3));
    geometry.setAttribute('aScatter', new THREE.BufferAttribute(aScatter, 3));
    geometry.setAttribute('aBurst', new THREE.BufferAttribute(aBurst, 3));
    geometry.setAttribute('aColor', new THREE.BufferAttribute(aColor, 3));
    geometry.setAttribute('aColor2', new THREE.BufferAttribute(aColor2, 3));
    geometry.setAttribute('aParams', new THREE.BufferAttribute(aParams, 3));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 80);

    const material = new THREE.ShaderMaterial({
        vertexShader,
        fragmentShader,
        uniforms: {
            uTime: { value: 0 },
            uMorph: { value: 0 },
            uRotate: { value: 0 },
            uSize: { value: 1 },
            uDpr: { value: 1 },
            uPixelRatio: { value: 1 },
            uDrift: { value: new THREE.Vector3(0.12, 0.18, 0.12) },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    points.userData.kind = kind;
    points.userData.count = count;

    layers.push(points);
    return points;
}

/** 把世界 y 归一化成 0..1 */
function t01(y, h) {
    return Math.min(1, Math.max(0, (y + h / 2) / h));
}

/* ---------------- 颜色策略 ---------------- */

function foliageColor(theme, outA, outB, t) {
    const dark = new THREE.Color(theme.leafDark);
    const mid = new THREE.Color(theme.leafMid);
    const light = new THREE.Color(theme.leafLight);
    const cool = new THREE.Color(theme.leafCool || theme.leafLight);

    // 高度决定明度
    if (t < 0.5) outA.copy(dark).lerp(mid, t * 2);
    else outA.copy(mid).lerp(light, (t - 0.5) * 2);

    // 约 18% 掺碎彩 / 冰蓝，形成彩色星尘
    const r = Math.random();
    if (r < 0.1) {
        outA.copy(cool);
        outB.copy(light);
    } else if (r < 0.18) {
        const c = theme.confetti[(Math.random() * theme.confetti.length) | 0];
        outA.setHex(c);
        outB.copy(light);
    } else {
        // 普通叶子：主色和相邻色之间随机渐变
        outB.copy(outA).lerp(light, 0.45);
    }

    const gain = theme.gain || 1;
    outA.multiplyScalar(gain * (0.85 + Math.random() * 0.3));
    outB.multiplyScalar(gain * (0.85 + Math.random() * 0.3));
}

function lightColor(theme, outA, outB) {
    // 螺旋灯带要比树身亮，但别过曝成白色 —— 1.5~1.9 倍是金色的甜点
    const base = new THREE.Color(theme.light);
    outA.copy(base).multiplyScalar(1.5);
    outB.copy(base).lerp(new THREE.Color(0xffe9a8), 0.4).multiplyScalar(1.9);
}

function dustColor(theme, outA, outB) {
    const base = new THREE.Color(theme.light);
    outA.copy(base).multiplyScalar(0.7);
    outB.copy(new THREE.Color(theme.leafLight)).multiplyScalar(0.8);
}

/* ---------------- 对外 API ---------------- */

let group = null;

export function initParticleSystem(parent) {
    group = new THREE.Group();
    parent.add(group);

    const P = CONFIG.particles;

    if (P.foliage) group.add(createLayer({ count: P.foliage, kind: 'foliage', colorFn: foliageColor }));
    if (P.lights) group.add(createLayer({ count: P.lights, kind: 'lights', colorFn: lightColor }));
    if (P.dust) group.add(createLayer({ count: P.dust, kind: 'dust', colorFn: dustColor }));

    return group;
}

export function particleGroup() {
    return group;
}

/** 每帧更新 uniform（CPU 只做这一件事）。 */
export function updateParticleUniforms({ time, morph, rotate, pixelRatio }) {
    for (let i = 0; i < layers.length; i++) {
        const u = layers[i].material.uniforms;
        u.uTime.value = time;
        u.uMorph.value = morph;
        u.uRotate.value = rotate;
        u.uPixelRatio.value = pixelRatio;
    }
}

/** 换主题时重刷颜色（重建 attribute，一次性开销）。 */
export function refreshParticleColors() {
    const theme = currentTheme();
    const h = CONFIG.particles.treeHeight;
    const colorA = new THREE.Color();
    const colorB = new THREE.Color();

    for (const points of layers) {
        const kind = points.userData.kind;
        const geo = points.geometry;
        const tree = geo.getAttribute('aTree').array;
        const c1 = geo.getAttribute('aColor');
        const c2 = geo.getAttribute('aColor2');
        const count = points.userData.count;

        const fn =
            kind === 'lights' ? lightColor : kind === 'dust' ? dustColor : foliageColor;

        for (let i = 0; i < count; i++) {
            const i3 = i * 3;
            fn(theme, colorA, colorB, t01(tree[i3 + 1], h));
            c1.array[i3] = colorA.r;
            c1.array[i3 + 1] = colorA.g;
            c1.array[i3 + 2] = colorA.b;
            c2.array[i3] = colorB.r;
            c2.array[i3 + 1] = colorB.g;
            c2.array[i3 + 2] = colorB.b;
        }
        c1.needsUpdate = true;
        c2.needsUpdate = true;
    }
}

/** 运行时降档：按比例隐藏尾部粒子（不改 buffer，只改 drawRange）。 */
export function setParticleRatio(ratio) {
    for (const points of layers) {
        const count = points.userData.count;
        points.geometry.setDrawRange(0, Math.max(1, Math.floor(count * ratio)));
    }
}

export function particleStats() {
    return layers.map((p) => ({
        kind: p.userData.kind,
        count: p.userData.count,
        drawn: p.geometry.drawRange.count,
    }));
}
