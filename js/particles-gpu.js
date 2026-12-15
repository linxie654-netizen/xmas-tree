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

/**
 * 形态目标值。
 *
 * 只有两个真实状态（按你的要求合并了「散开」和「满天」）：
 *   TREE   = 0    握拳 → 聚成圣诞树
 *   SCATTER= 1    张手 → 整个屏幕铺满彩色星尘（没有圆锥轮廓）
 *
 * BURST 保留为别名，指向同一个值，避免旧代码/按钮报错。
 */
export const MORPH_TARGET = { TREE: 0, SCATTER: 1, BURST: 1, FOCUS: 0 };

/* ============================================================
 * 顶点着色器
 * ============================================================ */

const vertexShader = /* glsl */ `
    attribute vec3 aTree;       // 聚成树时的位置
    attribute vec3 aScatter;    // 散开时的位置（铺满整个空间）
    attribute vec3 aBurst;      // 兼容旧数据（等同 aScatter）
    attribute vec3 aColor;      // 主色
    attribute vec3 aColor2;     // 副色
    attribute vec3 aParams;     // x=尺寸 y=闪烁频率 z=相位
    attribute float aKind;      // 0=星尘 1=灯带 2=装饰球 3=微尘 4=内部辉光
    attribute vec3 aRainbow;    // 旋转变色用的三个色相偏移（每颗粒子随机）

    uniform float uTime;
    uniform float uMorph;       // 0=树 1=铺满
    uniform float uRotate;      // 整体自转角
    uniform float uSize;
    uniform float uPixelRatio;
    uniform vec3  uDrift;
    uniform float uStarBoost;
    uniform float uColorCycle;  // 0..1 循环色相（旋转驱动）

    varying vec3  vColor;
    varying float vAlpha;
    varying float vKind;
    varying float vShine;

    /** 色相旋转：绕 RGB 空间旋转，保留亮度 */
    vec3 hueRotate(vec3 c, float angle) {
        const vec3 k = vec3(0.57735); // 1/sqrt(3)
        float cosA = cos(angle);
        return c * cosA + cross(k, c) * sin(angle) + k * dot(k, c) * (1.0 - cosA);
    }

    void main() {
        // ---------- 位置：树 → 铺满 ----------
        float k = smoothstep(0.0, 1.0, uMorph);
        vec3 pOut = mix(aTree, aScatter, k);

        /**
         * 散开时的涡旋：不同高度的粒子转得快慢不同（差速旋转），
         * 让整个画面像一团在缓慢旋转的星云，而不是静止的球壳。
         */
        if (uMorph > 0.01) {
            float swirl = uMorph * uTime * 0.18;
            float cs = cos(swirl);
            float ss = sin(swirl);
            float layer = 1.0 + pOut.y * 0.010;
            pOut.xz = mat2(cs, -ss, ss, cs) * pOut.xz * layer;

            // 散开时向外扩张一点，把画面撑满（近处粒子更靠外）
            float expand = 1.0 + uMorph * 0.28 * (0.6 + 0.4 * fract(aParams.z * 0.159));
            pOut *= expand;
        }

        // ---------- 整体自转 ----------
        float c = cos(uRotate);
        float s = sin(uRotate);
        pOut.xz = mat2(c, -s, s, c) * pOut.xz;

        // ---------- 漂浮 / 呼吸 ----------
        float ph = aParams.z;
        float driftScale = mix(1.0, 4.0, uMorph);
        pOut += vec3(
            sin(uTime * 0.7 + ph) * uDrift.x,
            sin(uTime * 0.9 + ph * 1.7) * uDrift.y,
            cos(uTime * 0.8 + ph * 1.3) * uDrift.z
        ) * driftScale;

        vec4 mv = modelViewMatrix * vec4(pOut, 1.0);
        gl_Position = projectionMatrix * mv;

        // ---------- 闪烁 ----------
        /**
         * 关键修正：启动瞬间（uTime≈0）必须均匀。
         *
         * 原来 twinkle = 0.62 + 0.38*sin(uTime*freq + ph)，
         * uTime=0 时它完全等于 0.62+0.38*sin(ph)。
         * 螺旋粒子按 t=sqrt(idx) 分布，相位 ph 也跟着索引走，
         * 于是「上半段相位集中在某区间」→ 启动瞬间上半亮下半暗，
         * 要等 uTime 涨起来相位打散才均匀。
         *
         * 现在用双频交叉：两个不同频率的 sin 相乘再取平均，
         * 任意时刻（包括 t=0）都近似均匀分布，不会出现整段偏亮。
         */
        /**
         * 闪烁：双频交叉，保证任意时刻（包括 t=0）分布均匀。
         *
         * 原来是 0.62 + 0.38*sin(uTime*freq + ph)，
         * t=0 时完全等于 0.62+0.38*sin(ph)，而螺旋粒子相位跟索引走，
         * 导致启动瞬间上半段亮、下半段暗，几秒后才均匀。
         *
         * 现在用两个互质频率叠加，基线提到 0.85，
         * 起伏只有 ±0.15 —— 启动即稳态，不会「先暗后亮」。
         */
        float tw1 = sin(uTime * aParams.y + ph);
        float tw2 = sin(uTime * aParams.y * 1.618 + ph * 2.399);
        float twinkle = 0.85 + 0.15 * (tw1 * 0.5 + tw2 * 0.5);

        float pulse = 0.0;
        if (aKind > 1.5 && aKind < 2.5) {
            pulse = pow(max(0.0, sin(uTime * 1.1 + ph * 2.0)), 8.0) * 0.9;
        } else if (aKind < 0.5) {
            pulse = pow(max(0.0, sin(uTime * 0.8 + ph * 3.0)), 14.0) * 1.4;
        }

        // ---------- 颜色 ----------
        float mixK = fract(ph * 0.159);
        vec3 base = mix(aColor, aColor2, mixK) * (twinkle + pulse);

        /**
         * 旋转变色：旋转时整体色相缓慢循环。
         *
         * 参考视频里旋转时画面色调会明显地从红→紫→蓝→金循环。
         * 每颗粒子有自己的相位偏移（aRainbow.x），所以不是一起变色，
         * 而是像彩虹波浪扫过整个画面 —— 这一点比「整体同时变色」好看很多。
         *
         * 幅度 1.0 表示走完整圈色相，保证变化明显。
         */
        if (uMorph > 0.05) {
            float wave = uColorCycle + aRainbow.x * 0.4;
            base = hueRotate(base, wave * 6.2831);
            // 变色时略微提亮，避免某些色相（蓝/紫）看起来变暗
            base *= 1.0 + 0.18 * abs(sin(wave * 3.1416));
        }

        // 灯带经过顶部时略微提亮（和星星呼应）
        // 幅度从 0.5 降到 0.15 —— 螺旋本身已经很亮，
        // 再叠 50% 会在脉冲瞬间过曝成白色，把树尖糊掉
        if (aKind > 0.5 && aKind < 1.5) {
            base *= 1.0 + uStarBoost * 0.15;
        }

        vColor = base;
        vKind = aKind;
        vShine = pulse;

        // ---------- 尺寸 ----------
        float sizeMul = 1.0;
        if (aKind > 1.5 && aKind < 2.5) sizeMul = 1.15;      // 装饰球
        else if (aKind > 0.5 && aKind < 1.5) sizeMul = 1.0;  // 灯带
        else if (aKind > 2.5 && aKind < 3.5) sizeMul = 0.7;  // 微尘
        else if (aKind > 3.5) sizeMul = 1.6;                 // 内部辉光

        /**
         * 尺寸随投影矩阵缩放。
         *
         * 关键修正：原来用固定常数 620/(-mv.z)。
         * 全屏后 camera.aspect 和 fov 都变了（applyFraming 重算），
         * 但 620 这个常数不变 → 粒子在屏幕上显得更小更淡。
         *
         * 现在改用 projectionMatrix[1][1]（= 1/tan(fov/2)）。
         * 这样无论窗口尺寸、fov、全屏与否，粒子的「视觉大小」
         * 都跟着画面一起缩放，全屏后不会突然变淡。
         *
         * 基准：fov=42° 时 proj[1][1] ≈ 2.60，用它做归一化基准。
         */
        float projScale = projectionMatrix[1][1] / 2.60;
        float size = aParams.x * uSize * uPixelRatio * sizeMul * mix(1.0, 2.3, uMorph);
        gl_PointSize = size * projScale * (620.0 / max(1.0, -mv.z));
        gl_PointSize = clamp(gl_PointSize, 1.4, 42.0);

        // ---------- 透明度 ----------
        /**
         * 加色混合下，粒子越密越亮。
         * 树状态粒子挤在锥体里，必须降低单颗不透明度，
         * 否则 5 万多颗叠起来直接白成一片（这就是过曝的根源）。
         *
         * 用「按种类区分 + 树状态压暗」的方式：
         *  - 树状态：星尘 0.34（很低，靠数量堆密度而不是靠亮度）
         *  - 散开状态：0.85（粒子摊开了，单颗可以亮）
         */
        float alphaBase;
        if (aKind > 3.5) {
            alphaBase = 0.18;                     // 内部辉光：很淡
        } else if (aKind > 1.5 && aKind < 2.5) {
            alphaBase = mix(0.78, 0.92, uMorph);   // 装饰球
        } else if (aKind > 0.5 && aKind < 1.5) {
            /**
             * 灯带：明显高于树身（0.34），否则会被绿色淹没。
             * 0.72 是「能看清金色光带但不糊成白」的平衡点。
             */
            alphaBase = mix(0.72, 0.9, uMorph);
        } else if (aKind > 2.5 && aKind < 3.5) {
            alphaBase = mix(0.32, 0.8, uMorph);    // 微尘
        } else {
            alphaBase = mix(0.34, 0.85, uMorph);   // 树身星尘
        }

        vAlpha = alphaBase * (0.62 + 0.38 * twinkle);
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
            ) * 0.3;

            /**
             * 核心亮度从 1.35 降到 0.75。
             * 加色混合下，密集粒子的核心会互相叠加，
             * 1.35 倍直接冲到 1.0 以上 → 白色过曝。
             * 0.75 留出余量，密集区域才显示得出颜色。
             */
            col = vColor * (0.72 + 0.75 * core);
            alpha = (glow + cross * core) * vAlpha;
        }

        // 闪耀脉冲时额外提亮（幅度收小，避免脉冲瞬间过曝）
        col += vColor * vShine * 0.45;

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
    const aRainbow = new Float32Array(count * 3);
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
         * ---------- 散开位置：铺满整个屏幕的密集粒子云 ----------
         *
         * 参考视频里散开后是「密密麻麻铺满画面」的一片彩色星尘，
         * 不是稀疏的星空球壳。所以这里用：
         *  - 立方根半径分布 → 体积内均匀（近处远处都有，纵深足）
         *  - 半径范围放大到 38 → 相机视野被完全填满
         *  - 少量「近景」粒子故意放得很近 → 形成明显的大小层次
         */
        {
            const u1 = Math.random();
            const u2 = Math.random();
            const theta = u1 * TAU;
            const phi = Math.acos(2 * u2 - 1);

            // 12% 的粒子放到很近的位置（大颗粒前景，增强纵深感）
            const isNear = Math.random() < 0.12;
            let rad;
            if (isNear) {
                rad = 9 + Math.random() * 8;
            } else {
                // 立方根 → 球体内均匀，最大到 38 把画面撑满
                rad = 14 + 26 * Math.cbrt(Math.random());
            }

            aScatter[i3] = rad * Math.sin(phi) * Math.cos(theta);
            aScatter[i3 + 1] = rad * Math.cos(phi) * 0.95;
            aScatter[i3 + 2] = rad * Math.sin(phi) * Math.sin(theta);
        }

        // aBurst 与 aScatter 相同（已合并两个状态，保留属性只为兼容）
        aBurst[i3] = aScatter[i3];
        aBurst[i3 + 1] = aScatter[i3 + 1];
        aBurst[i3 + 2] = aScatter[i3 + 2];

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

        // ---------- 彩虹相位：旋转变色时每颗粒子错开，形成波浪扫过的效果 ----------
        aRainbow[i3] = Math.random();
        aRainbow[i3 + 1] = Math.random();
        aRainbow[i3 + 2] = Math.random();
    }

    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aTree', new THREE.BufferAttribute(aTree, 3));
    geometry.setAttribute('aScatter', new THREE.BufferAttribute(aScatter, 3));
    geometry.setAttribute('aBurst', new THREE.BufferAttribute(aBurst, 3));
    geometry.setAttribute('aColor', new THREE.BufferAttribute(aColor, 3));
    geometry.setAttribute('aColor2', new THREE.BufferAttribute(aColor2, 3));
    geometry.setAttribute('aParams', new THREE.BufferAttribute(aParams, 3));
    geometry.setAttribute('aKind', new THREE.BufferAttribute(aKind, 1));
    geometry.setAttribute('aRainbow', new THREE.BufferAttribute(aRainbow, 3));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 120);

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
            uColorCycle: { value: 0 },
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

/**
 * 树身星尘：锥体体积内均匀，360° 都有。
 *
 * 顶部修正：
 * 1. 锥尖截面积趋近 0，粒子挤在一起会叠加过曝 → 顶部粒子缩小
 * 2. 树尖不能顶到星星 → 高度上限压到 0.94，给星星留空间
 */
function treeFoliage(i, count, out, meta) {
    const H = h();
    const Rt = R();
    // 高度：偏底部但上部够用；上限 0.94 让树尖不顶到星星
    const t = Math.pow(Math.random(), 0.8) * 0.94;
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

    /**
     * 尺寸：顶部缩小。
     * t > 0.8 之后逐渐缩到 45%，抵消锥尖的叠加过曝。
     */
    const tipShrink = 1 - Math.pow(Math.max(0, (t - 0.8) / 0.2), 1.4) * 0.55;
    meta.size = CONFIG.particles.leafSize * (0.45 + Math.random() * 1.15) * tipShrink;
    meta.freq = 0.8 + Math.random() * 2.4;
}

/**
 * 金色螺旋：从树底一直盘到树顶星星。
 *
 * 沿「弧长」分布（sqrt 补偿半径变化），保证密度一致不断裂。
 *
 * 关键修正：半径下限不能是固定值。
 * 之前用 max(R*(1-t), 0.35)，t>0.9 时半径几乎不变，
 * 粒子全堆在树尖 → 树尖过曝、上半段发白。
 * 现在改成「跟着锥面等比收窄 + 很小的下限」，
 * 让螺旋末端自然汇聚到星星正下方，而不是糊成一团。
 */
function treeSpiral(i, count, out, meta) {
    const H = h();
    const Rt = R();
    const idx = i / Math.max(1, count - 1);

    /**
     * 沿高度均匀分布（不是 sqrt）。
     *
     * sqrt 分布是为了补偿「半径大→弧长、半径小→弧长短」，
     * 但它会让底部粒子极少、顶部密集，启动瞬间看起来
     * 「螺旋堆在树顶」。改成线性 + 轻微上偏，密度从头到尾一致。
     */
    const t = (0.12 + 0.88 * idx) * CONFIG.particles.spiralTopT;

    const y = t * H - H / 2;
    // 半径严格跟着锥面收窄，下限只给 0.12（很小），避免顶部堆成一坨
    const rMax = Math.max(Rt * (1.0 - t), 0.12);
    const angle = t * CONFIG.particles.spiralTurns * TAU;

    // 12% 粒子脱离光带扩散成金色光雾
    const stray = Math.random() < 0.12 ? 1.0 + Math.random() * 0.5 : 1.0;
    const jitterY = (Math.random() - 0.5) * 0.3;
    const jitterR = (Math.random() - 0.5) * 0.16;

    const rr = rMax * 1.15 * stray + jitterR;
    out.set(Math.cos(angle) * rr, y + jitterY, Math.sin(angle) * rr);

    /**
     * 尺寸：顶部粒子缩小。
     * 树尖空间小，同样大小的粒子挤在一起会叠加过曝，
     * 所以越靠顶越小，视觉密度才均匀。
     */
    const tipShrink = 1 - Math.pow(Math.max(0, (t - 0.75) / 0.25), 1.5) * 0.55;
    meta.size = CONFIG.particles.lightSize * (0.85 + Math.random() * 0.4) * tipShrink;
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

    /**
     * 颜色沿高度平滑过渡。
     *
     * 之前的问题：上半段用 leafLight（0x9dffbb，很亮）做目标色，
     * 加上粒子密集叠加，直接白掉。现在：
     *  - 主色区间拉长（0~0.65 都是深绿到主色）
     *  - 顶部只混到 leafLight 的 45%，保留绿色
     *  - 顶部再额外压暗（tipDim）
     */
    if (t < 0.65) {
        const k = Math.pow(t / 0.65, 0.9);
        outA.copy(dark).lerp(mid, k);
    } else {
        const k = Math.pow((t - 0.65) / 0.35, 1.8);
        outA.copy(mid).lerp(light, k * 0.45);
    }

    const r = Math.random();
    if (r < 0.09) {
        // 冰蓝点缀（降低比例，避免抢绿色）
        outA.copy(cool).multiplyScalar(0.85);
        outB.copy(light).multiplyScalar(0.7);
    } else if (r < 0.18) {
        const c = theme.confetti[(Math.random() * theme.confetti.length) | 0];
        outA.setHex(c);
        outB.copy(light).multiplyScalar(0.8);
    } else {
        // 普通叶子：主色和「稍亮一点的主色」之间渐变，不是纯亮色
        outB.copy(outA).lerp(light, 0.3);
    }

    const gain = theme.gain || 1;
    // 底部略微提亮（抵消深色在背光面的暗沉）
    const bottomBoost = 1 + (1 - t) * 0.18;
    /**
     * 顶部压暗：t > 0.62 之后逐步降到 0.35 倍。
     *
     * 锥尖截面积趋近 0，同样的粒子数挤在极小空间里，
     * 加色混合必然过曝。唯一可靠的办法就是把顶部亮度压下去。
     */
    const tipDim = 1 - Math.pow(Math.max(0, (t - 0.62) / 0.38), 1.0) * 0.65;

    outA.multiplyScalar(gain * bottomBoost * tipDim * (0.85 + Math.random() * 0.3));
    outB.multiplyScalar(gain * bottomBoost * tipDim * (0.85 + Math.random() * 0.3));
}

function lightColor(theme, outA, outB) {
    // 螺旋灯带要比树身亮，但别过曝成白色 —— 1.25~1.5 倍是金色的甜点
    const base = new THREE.Color(theme.light);
    outA.copy(base).multiplyScalar(1.25);
    outB.copy(base).lerp(new THREE.Color(0xffe9a8), 0.35).multiplyScalar(1.5);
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
export function updateParticleUniforms({ time, morph, rotate, pixelRatio, starBoost = 0, colorCycle = 0 }) {
    for (let i = 0; i < layers.length; i++) {
        const u = layers[i].material.uniforms;
        u.uTime.value = time;
        u.uMorph.value = morph;
        u.uRotate.value = rotate;
        u.uPixelRatio.value = pixelRatio;
        u.uStarBoost.value = starBoost;
        u.uColorCycle.value = colorCycle;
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
