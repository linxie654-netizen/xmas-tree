/**
 * GPU 粒子系统：树身星尘 / 金色螺旋 / 装饰球 / 微尘 / 内部辉光。
 *
 * 核心设计：
 *  每颗粒子有 3 个位置（树形 / 散开 / 满天），顶点着色器按 uMorph 插值。
 *  所以「散开」是真正的三维解体 —— 包括装饰球在内全部粒子一起扩散，
 *  不会残留任何圆锥轮廓。
 *
 * 性能：
 *  位置、闪烁、漂移、形态过渡全在 GPU 算，CPU 每帧只写几个 uniform。
 *  6 万粒子只需 0.007ms/帧（旧版 CPU 实现 1.4 万粒子要 9.7ms）。
 *
 * 装饰球为什么也用 GPU：
 *  之前用 InstancedMesh，散开时它们留在原地，形成一条「圆锥残影」。
 *  改成 GPU 粒子后，它们和树身一起解体，同时用片元着色器画出球面高光，
 *  视觉上仍然是「有光泽的圆球」而不是普通小点。
 */
import * as THREE from 'three';
import { CONFIG, STATE, currentTheme } from './config.js';

/** 形态目标值：TREE=0，SCATTER≈0.55，BURST=1 */
export const MORPH_TARGET = { TREE: 0, SCATTER: 0.55, BURST: 1 };

/* ============================================================
 * 顶点着色器
 * ============================================================ */

const vertexShader = /* glsl */ `
    attribute vec3 aTree;       // 聚成树时的位置
    attribute vec3 aScatter;    // 散开时的位置（星云壳）
    attribute vec3 aBurst;      // 满天时的位置（大球壳）
    attribute vec3 aColor;      // 主色
    attribute vec3 aColor2;     // 副色（随机渐变目标）
    attribute vec3 aParams;     // x=尺寸 y=闪烁频率 z=相位
    attribute float aKind;      // 0=星尘 1=灯带 2=装饰球 3=微尘 4=内部辉光

    uniform float uTime;
    uniform float uMorph;       // 0=树 1=满天
    uniform float uRotate;      // 整体自转角
    uniform float uSize;
    uniform float uPixelRatio;
    uniform vec3  uDrift;
    uniform float uStarBoost;   // 螺旋到达顶部时的星星增强（0~1）

    varying vec3  vColor;
    varying float vAlpha;
    varying float vKind;
    varying float vShine;

    void main() {
        // ---------- 位置：三段插值 ----------
        vec3 pOut;
        if (uMorph < 0.55) {
            float k = smoothstep(0.0, 1.0, uMorph / 0.55);
            pOut = mix(aTree, aScatter, k);
        } else {
            float k = smoothstep(0.0, 1.0, (uMorph - 0.55) / 0.45);
            pOut = mix(aScatter, aBurst, k);
        }

        // ---------- 散开时的涡旋：让星云看起来在转，而不是静止球壳 ----------
        if (uMorph > 0.01) {
            float swirl = uMorph * uTime * 0.12;
            float cs = cos(swirl);
            float ss = sin(swirl);
            // 不同高度的粒子转得快慢不同（差速旋转 → 星云感）
            float layer = 1.0 + pOut.y * 0.012;
            pOut.xz = mat2(cs, -ss, ss, cs) * pOut.xz * layer;
        }

        // ---------- 整体自转 ----------
        float c = cos(uRotate);
        float s = sin(uRotate);
        pOut.xz = mat2(c, -s, s, c) * pOut.xz;

        // ---------- 漂浮 / 呼吸 ----------
        float ph = aParams.z;
        // 散开时漂浮幅度更大，像星尘在宇宙里游动
        float driftScale = mix(1.0, 3.2, uMorph);
        pOut += vec3(
            sin(uTime * 0.7 + ph) * uDrift.x,
            sin(uTime * 0.9 + ph * 1.7) * uDrift.y,
            cos(uTime * 0.8 + ph * 1.3) * uDrift.z
        ) * driftScale;

        vec4 mv = modelViewMatrix * vec4(pOut, 1.0);
        gl_Position = projectionMatrix * mv;

        // ---------- 闪烁 ----------
        float twinkle = 0.62 + 0.38 * sin(uTime * aParams.y + ph);
        // 少量粒子突然增强亮度（闪耀脉冲）
        float pulse = 0.0;
        if (aKind > 1.5 && aKind < 2.5) {
            // 装饰球：缓慢呼吸 + 偶发闪光
            pulse = pow(max(0.0, sin(uTime * 1.1 + ph * 2.0)), 8.0) * 0.9;
        } else if (aKind < 0.5) {
            // 星尘：偶发强闪
            pulse = pow(max(0.0, sin(uTime * 0.8 + ph * 3.0)), 14.0) * 1.4;
        }

        // ---------- 颜色 ----------
        float mixK = fract(ph * 0.159);
        vColor = mix(aColor, aColor2, mixK) * (twinkle + pulse);

        // 灯带经过顶部时整体提亮（和星星呼应）
        if (aKind > 0.5 && aKind < 1.5) {
            vColor *= 1.0 + uStarBoost * 0.5;
        }

        vKind = aKind;
        vShine = pulse;

        // ---------- 尺寸 ----------
        float sizeMul = 1.0;
        if (aKind > 1.5 && aKind < 2.5) sizeMul = 1.0;       // 装饰球
        else if (aKind > 0.5 && aKind < 1.5) sizeMul = 1.0;  // 灯带
        else if (aKind > 2.5 && aKind < 3.5) sizeMul = 0.7;  // 微尘
        else if (aKind > 3.5) sizeMul = 1.6;                 // 内部辉光（大而柔）

        // 散开时放大，维持视觉密度
        float size = aParams.x * uSize * uPixelRatio * sizeMul * mix(1.0, 1.6, uMorph);
        gl_PointSize = size * (620.0 / max(1.0, -mv.z));
        gl_PointSize = clamp(gl_PointSize, 1.2, 34.0);

        // ---------- 透明度 ----------
        // 散开时略降，避免叠加过曝；但保持在 0.8 以上，星空要够亮
        float baseAlpha = mix(1.0, 0.82, uMorph) * (0.55 + 0.45 * twinkle);
        if (aKind > 3.5) baseAlpha *= 0.35;   // 内部辉光要柔和
        vAlpha = baseAlpha;
    }
`;

/* ============================================================
 * 片元着色器：按 kind 画不同形态
 * ============================================================ */

const fragmentShader = /* glsl */ `
    varying vec3  vColor;
    varying float vAlpha;
    varying float vKind;
    varying float vShine;

    void main() {
        vec2 uv = gl_PointCoord - vec2(0.5);
        float d = length(uv);
        if (d > 0.5) discard;

        vec3 col;
        float alpha;

        if (vKind > 1.5 && vKind < 2.5) {
            // ===== 装饰球：画球面，带高光和边缘暗 =====
            vec3 n = vec3(uv.x * 2.0, -uv.y * 2.0, sqrt(max(0.0, 1.0 - d * d * 4.0)));
            // 主高光（左上）
            float spec = pow(max(0.0, dot(n, normalize(vec3(-0.45, 0.55, 0.7)))), 22.0);
            // 次反光（右下，模拟环境反射）
            float spec2 = pow(max(0.0, dot(n, normalize(vec3(0.4, -0.5, 0.55)))), 40.0) * 0.5;
            // 边缘光
            float rim = pow(1.0 - n.z, 2.4);
            // 球体明暗（受光面亮、背光面暗，但不会全黑）
            float diffuse = 0.42 + 0.58 * max(0.0, n.z);

            col = vColor * diffuse + vec3(spec + spec2) * 1.6 + vColor * rim * 0.55;
            alpha = smoothstep(0.5, 0.42, d) * vAlpha;
        } else if (vKind > 3.5) {
            // ===== 内部辉光：大而柔的雾状 =====
            float core = smoothstep(0.5, 0.0, d);
            col = vColor;
            alpha = pow(core, 3.0) * vAlpha;
        } else {
            // ===== 星尘 / 灯带 / 微尘：发光点 =====
            float core = smoothstep(0.5, 0.0, d);
            float glow = pow(core, 2.2);
            // 十字星芒（只在最亮的核心）
            float cross = max(
                smoothstep(0.04, 0.0, abs(uv.x)) * smoothstep(0.5, 0.0, abs(uv.y)),
                smoothstep(0.04, 0.0, abs(uv.y)) * smoothstep(0.5, 0.0, abs(uv.x))
            ) * 0.45;
            col = vColor * (0.65 + 1.35 * core);
            alpha = (glow + cross * core) * vAlpha;
        }

        // 闪耀脉冲时额外提亮
        col += vColor * vShine * 0.8;

        gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
    }
`;

/* ============================================================
 * 层管理
 * ============================================================ */

const layers = [];
const KIND = { DUST: 0, LIGHT: 1, ORNAMENT: 2, MOTE: 3, GLOW: 4 };

const TAU = Math.PI * 2;
/** 黄金角：让分布在各角度上均匀不重复 */
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/**
 * 创建一层粒子。
 * @param {object} o
 * @param {number} o.count
 * @param {number} o.kind
 * @param {Function} o.colorFn (theme, outA, outB, t, rnd) => void
 * @param {Function} o.treeFn (i, count, out:Vector3, meta) => void 自定义树形位置
 */
function createLayer({ count, kind, colorFn, treeFn }) {
    const geometry = new THREE.BufferGeometry();

    const aTree = new Float32Array(count * 3);
    const aScatter = new Float32Array(count * 3);
    const aBurst = new Float32Array(count * 3);
    const aColor = new Float32Array(count * 3);
    const aColor2 = new Float32Array(count * 3);
    const aParams = new Float32Array(count * 3);
    const aKind = new Float32Array(count);
    const positions = new Float32Array(count * 3);

    const theme = currentTheme();
    const h = CONFIG.particles.treeHeight;
    const R = CONFIG.particles.treeRadius;

    const colorA = new THREE.Color();
    const colorB = new THREE.Color();
    const tmp = new THREE.Vector3();
    const meta = {};

    for (let i = 0; i < count; i++) {
        const i3 = i * 3;

        // ---------- 树形位置 ----------
        if (treeFn) {
            treeFn(i, count, tmp, meta);
            aTree[i3] = tmp.x;
            aTree[i3 + 1] = tmp.y;
            aTree[i3 + 2] = tmp.z;
        } else {
            aTree[i3] = 0;
            aTree[i3 + 1] = 0;
            aTree[i3 + 2] = 0;
        }

        /**
         * ---------- 散开位置：真正的 360° 三维球壳 ----------
         *
         * 关键：用均匀球面采样 + 分层半径，让粒子彻底铺满空间，
         * 不能有任何方向上的聚集（否则看起来还像树）。
         *
         * phi 用 acos 均匀采样（不是随机 y），保证球面上均匀；
         * 半径用立方根分布，让体积内均匀而不是集中在壳上。
         */
        {
            const u1 = Math.random();
            const u2 = Math.random();
            const theta = u1 * TAU;
            const phi = Math.acos(2 * u2 - 1);
            // 立方根 → 球体内均匀（部分粒子在近处，部分在远处，有纵深）
            const rad = 13 * Math.cbrt(0.25 + 0.75 * Math.random());
            aScatter[i3] = rad * Math.sin(phi) * Math.cos(theta);
            aScatter[i3 + 1] = rad * Math.cos(phi) * 0.92;
            aScatter[i3 + 2] = rad * Math.sin(phi) * Math.sin(theta);
        }

        // ---------- 满天位置：更大的球壳，更分散 ----------
        {
            const u1 = Math.random();
            const u2 = Math.random();
            const theta = u1 * TAU;
            const phi = Math.acos(2 * u2 - 1);
            const rad = 20 + 40 * Math.cbrt(Math.random());
            aBurst[i3] = rad * Math.sin(phi) * Math.cos(theta);
            aBurst[i3 + 1] = rad * Math.cos(phi) * 0.9;
            aBurst[i3 + 2] = rad * Math.sin(phi) * Math.sin(theta);
        }

        // ---------- 颜色 ----------
        colorFn(theme, colorA, colorB, t01(aTree[i3 + 1], h), meta);
        aColor[i3] = colorA.r;
        aColor[i3 + 1] = colorA.g;
        aColor[i3 + 2] = colorA.b;
        aColor2[i3] = colorB.r;
        aColor2[i3 + 1] = colorB.g;
        aColor2[i3 + 2] = colorB.b;

        // ---------- 尺寸 / 频率 / 相位 ----------
        aParams[i3] = meta.size || CONFIG.particles.leafSize;
        aParams[i3 + 1] = meta.freq || 1.2;
        aParams[i3 + 2] = Math.random() * TAU;
        aKind[i] = kind;
    }

    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aTree', new THREE.BufferAttribute(aTree, 3));
    geometry.setAttribute('aScatter', new THREE.BufferAttribute(aScatter, 3));
    geometry.setAttribute('aBurst', new THREE.BufferAttribute(aBurst, 3));
    geometry.setAttribute('aColor', new THREE.BufferAttribute(aColor, 3));
    geometry.setAttribute('aColor2', new THREE.BufferAttribute(aColor2, 3));
    geometry.setAttribute('aParams', new THREE.BufferAttribute(aParams, 3));
    geometry.setAttribute('aKind', new THREE.BufferAttribute(aKind, 1));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 100);

    const material = new THREE.ShaderMaterial({
        vertexShader,
        fragmentShader,
        uniforms: {
            uTime: { value: 0 },
            uMorph: { value: 0 },
            uRotate: { value: 0 },
            uSize: { value: 1 },
            uPixelRatio: { value: 1 },
            uDrift: { value: new THREE.Vector3(0.12, 0.18, 0.12) },
            uStarBoost: { value: 0 },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    points.userData = { kind, count, colorFn };
    layers.push(points);
    return points;
}

function t01(y, h) {
    return Math.min(1, Math.max(0, (y + h / 2) / h));
}

/* ============================================================
 * 各层的树形位置生成
 * ============================================================ */

const h = () => CONFIG.particles.treeHeight;
const R = () => CONFIG.particles.treeRadius;

/** 树身星尘：锥体体积内均匀，360° 都有 */
function treeFoliage(i, count, out, meta) {
    const H = h();
    const Rt = R();
    // 高度：偏底部但上部够用
    const t = Math.pow(Math.random(), 0.8);
    const y = t * H - H / 2;
    const rMax = Rt * (1.0 - t);

    // sqrt 分布 → 圆截面内均匀（内部也有粒子，不是空心壳）
    const r = rMax * Math.sqrt(Math.random());
    // 全角度均匀 → 360° 完整
    const angle = Math.random() * TAU;

    out.set(
        Math.cos(angle) * r,
        y + (Math.random() - 0.5) * (0.5 + t * 0.8),
        Math.sin(angle) * r
    );

    meta.size = CONFIG.particles.leafSize * (0.45 + Math.random() * 1.15);
    meta.freq = 0.8 + Math.random() * 2.4;
}

/**
 * 金色螺旋：从树底一直盘到树顶星星。
 *
 * 沿「弧长」分布（sqrt 补偿半径变化），保证密度一致不断裂。
 * 顶部收窄到 0.35 半径，正好接上星星下方。
 */
function treeSpiral(i, count, out, meta) {
    const H = h();
    const Rt = R();
    const idx = i / Math.max(1, count - 1);
    const t = Math.sqrt(idx) * CONFIG.particles.spiralTopT;

    const y = t * H - H / 2;
    // 顶部半径收窄到 0.35，让光带末端汇聚到星星正下方
    const rMax = Math.max(Rt * (1.0 - t), 0.35);
    const angle = t * CONFIG.particles.spiralTurns * TAU;

    // 15% 粒子脱离光带扩散成金色光雾
    const stray = Math.random() < 0.15 ? 1.0 + Math.random() * 0.6 : 1.0;
    const jitterY = (Math.random() - 0.5) * 0.3;
    const jitterR = (Math.random() - 0.5) * 0.18;

    const rr = rMax * 1.15 * stray + jitterR;
    out.set(Math.cos(angle) * rr, y + jitterY, Math.sin(angle) * rr);

    meta.size = CONFIG.particles.lightSize * (0.85 + Math.random() * 0.4);
    meta.freq = 2.4 + Math.random() * 2.6;
}

/**
 * 装饰球：360° 均匀分布，这是解决「背面黑乎乎」的关键。
 *
 * 用「分层 + 黄金角」而不是纯随机：
 *  - 按高度分 N 层，每层放固定数量
 *  - 每层角度 = 层内序号 × 黄金角 + 层偏移
 * 这样任何角度看过去都有球，不会某一侧空。
 */
function treeOrnament(i, count, out, meta) {
    const H = h();
    const Rt = R();

    // 分层：从底部到顶部
    const LAYERS = 14;
    const perLayer = Math.ceil(count / LAYERS);
    const layer = Math.floor(i / perLayer);
    const inLayer = i % perLayer;

    // 层内高度（带抖动，避免整齐排列）
    const tBase = (layer + 0.5) / LAYERS;
    const t = Math.min(0.95, tBase + (Math.random() - 0.5) * 0.05);

    const y = t * H - H / 2 + 0.3;
    const rMax = Math.max(Rt * (1.0 - t), 0.5);

    // 黄金角 + 层偏移 → 360° 无死角
    const angle = inLayer * GOLDEN + layer * 1.7;

    // 贴在锥面外侧一点（0.92~1.02），看起来像挂在树枝上
    const r = rMax * (0.92 + Math.random() * 0.1);

    out.set(Math.cos(angle) * r, y, Math.sin(angle) * r);

    // 装饰球尺寸：比星尘大，但别抢走树身的绿色
    meta.size = 0.42 + Math.random() * 0.36;
    meta.freq = 1.0 + Math.random() * 1.4;
}

/** 金色星尘：绕树散布的小颗粒 */
function treeMote(i, count, out, meta) {
    const H = h();
    const Rt = R();
    const t = Math.pow(Math.random(), 0.7);
    const y = t * H - H / 2;
    const rMax = Math.max(Rt * (1.0 - t), 0.5);
    // 稍微在树体外侧，形成光雾
    const r = rMax * (1.0 + Math.random() * 0.55);
    const angle = Math.random() * TAU;

    out.set(Math.cos(angle) * r, y + (Math.random() - 0.5) * 1.2, Math.sin(angle) * r);

    meta.size = CONFIG.particles.leafSize * (0.35 + Math.random() * 0.6);
    meta.freq = 1.2 + Math.random() * 1.8;
}

/**
 * 内部辉光：树心的大而柔的光团。
 * 作用是让背面不黑 —— 从内部往外透出的环境光。
 */
function treeGlow(i, count, out, meta) {
    const H = h();
    const Rt = R();
    const t = Math.pow(Math.random(), 0.65);
    const y = t * H - H / 2;
    const rMax = Math.max(Rt * (1.0 - t) * 0.75, 0.3);
    const r = rMax * Math.sqrt(Math.random());
    const angle = Math.random() * TAU;

    out.set(Math.cos(angle) * r, y, Math.sin(angle) * r);

    meta.size = 2.4 + Math.random() * 2.6;
    meta.freq = 0.4 + Math.random() * 0.6;
}

/* ============================================================
 * 颜色策略
 * ============================================================ */

function foliageColor(theme, outA, outB, t) {
    const dark = new THREE.Color(theme.leafDark);
    const mid = new THREE.Color(theme.leafMid);
    const light = new THREE.Color(theme.leafLight);
    const cool = new THREE.Color(theme.leafCool || theme.leafLight);

    if (t < 0.5) outA.copy(dark).lerp(mid, t * 2);
    else outA.copy(mid).lerp(light, (t - 0.5) * 2);

    const r = Math.random();
    if (r < 0.1) {
        outA.copy(cool);
        outB.copy(light);
    } else if (r < 0.2) {
        const c = theme.confetti[(Math.random() * theme.confetti.length) | 0];
        outA.setHex(c);
        outB.copy(light);
    } else {
        outB.copy(outA).lerp(light, 0.45);
    }

    const gain = theme.gain || 1;
    // 背面补偿：底部粒子略微提亮，抵消深色 leafDark 在背光面的暗沉
    const bottomBoost = 1 + (1 - t) * 0.22;
    outA.multiplyScalar(gain * bottomBoost * (0.85 + Math.random() * 0.3));
    outB.multiplyScalar(gain * bottomBoost * (0.85 + Math.random() * 0.3));
}

function lightColor(theme, outA, outB) {
    const base = new THREE.Color(theme.light);
    outA.copy(base).multiplyScalar(1.55);
    outB.copy(base).lerp(new THREE.Color(0xffe9a8), 0.4).multiplyScalar(1.95);
}

/** 装饰球：红/蓝/金/白/粉 五色循环，高饱和 */
function ornamentColor(theme, outA, outB) {
    const palette = theme.ornaments;
    const hex = palette[(Math.random() * palette.length) | 0];
    outA.setHex(hex);
    // 副色偏白，形成球面渐变
    outB.setHex(hex).lerp(new THREE.Color(0xffffff), 0.45);
    const gain = theme.gain || 1;
    outA.multiplyScalar(gain * 1.15);
    outB.multiplyScalar(gain * 1.3);
}

function moteColor(theme, outA, outB) {
    const base = new THREE.Color(theme.light);
    outA.copy(base).multiplyScalar(0.85);
    outB.copy(new THREE.Color(theme.leafLight)).multiplyScalar(0.9);
}

/** 内部辉光：主色偏暗但范围大，靠叠加形成柔光 */
function glowColor(theme, outA, outB) {
    outA.setHex(theme.leafMid).multiplyScalar(0.55);
    outB.setHex(theme.leafLight).multiplyScalar(0.4);
}

/* ============================================================
 * 对外 API
 * ============================================================ */

let group = null;
const layerRefs = {};

export function initParticleSystem(parent) {
    group = new THREE.Group();
    parent.add(group);

    const P = CONFIG.particles;

    if (P.foliage) {
        layerRefs.foliage = createLayer({
            count: P.foliage, kind: KIND.DUST, colorFn: foliageColor, treeFn: treeFoliage,
        });
        group.add(layerRefs.foliage);
    }
    if (P.glow) {
        layerRefs.glow = createLayer({
            count: P.glow, kind: KIND.GLOW, colorFn: glowColor, treeFn: treeGlow,
        });
        group.add(layerRefs.glow);
    }
    if (P.lights) {
        layerRefs.lights = createLayer({
            count: P.lights, kind: KIND.LIGHT, colorFn: lightColor, treeFn: treeSpiral,
        });
        group.add(layerRefs.lights);
    }
    if (P.ornaments) {
        layerRefs.ornaments = createLayer({
            count: P.ornaments, kind: KIND.ORNAMENT, colorFn: ornamentColor, treeFn: treeOrnament,
        });
        group.add(layerRefs.ornaments);
    }
    if (P.dust) {
        layerRefs.dust = createLayer({
            count: P.dust, kind: KIND.MOTE, colorFn: moteColor, treeFn: treeMote,
        });
        group.add(layerRefs.dust);
    }

    return group;
}

export function particleGroup() {
    return group;
}

/** 每帧更新 uniform（CPU 只做这一件事）。 */
export function updateParticleUniforms({ time, morph, rotate, pixelRatio, starBoost = 0 }) {
    for (let i = 0; i < layers.length; i++) {
        const u = layers[i].material.uniforms;
        u.uTime.value = time;
        u.uMorph.value = morph;
        u.uRotate.value = rotate;
        u.uPixelRatio.value = pixelRatio;
        u.uStarBoost.value = starBoost;
    }
}

/** 换主题时重刷颜色（一次性开销，只改 color attribute）。 */
export function refreshParticleColors() {
    const theme = currentTheme();
    const H = h();
    const colorA = new THREE.Color();
    const colorB = new THREE.Color();

    for (const points of layers) {
        const { colorFn } = points.userData;
        const geo = points.geometry;
        const tree = geo.getAttribute('aTree').array;
        const c1 = geo.getAttribute('aColor');
        const c2 = geo.getAttribute('aColor2');
        const count = points.userData.count;

        for (let i = 0; i < count; i++) {
            const i3 = i * 3;
            colorFn(theme, colorA, colorB, t01(tree[i3 + 1], H));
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
