/**
 * 极光（Aurora Borealis）—— 帘幕版。
 *
 * 设计依据（真实极光摄影的共同特征）：
 *  1. 一条横贯天空的**连续帘幕**，不是离散光斑
 *  2. 帘幕有明确的下沿（亮、锐利）和上沿（渐隐）
 *  3. 帘幕内部有大量**垂直细丝**（这是极光最标志性的特征）
 *  4. 颜色：下沿翠绿 → 中部青蓝 → 上沿紫红
 *  5. 整体缓慢横向漂移，细丝轻微摇曳
 *
 * 关键设计决策（踩过的坑）：
 *  - 不能用「高频正弦」做光线，会变成规律椭圆光斑
 *  - 帘幕形状必须由低频噪声决定（大尺度起伏）
 *  - 垂直细丝用「沿 x 的高频噪声」而不是 sin，
 *    因为 sin 太规律，噪声才有自然的粗细不均
 */
import * as THREE from 'three';

const vertexShader = /* glsl */ `
    varying vec2 vUv;
    void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.9999, 1.0);
    }
`;

const fragmentShader = /* glsl */ `
    precision highp float;

    uniform float uTime;
    uniform float uIntensity;
    uniform vec3  uColorA;
    uniform vec3  uColorB;
    uniform vec3  uColorC;
    uniform vec2  uResolution;

    varying vec2 vUv;

    float hash(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
    }

    float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
            mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
            mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
            u.y
        );
    }

    float fbm(vec2 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 4; i++) {
            v += a * noise(p);
            p *= 2.03;
            a *= 0.5;
        }
        return v;
    }

    void main() {
        vec2 uv = vUv;

        /**
         * 天空区域：屏幕上 58%。
         *
         * 关键：不能用硬 discard 在 horizon 处切一刀 ——
         * 那会在 horizon 产生一条笔直的水平硬边（实测截图可见）。
         *
         * 改成用 smoothstep 做柔和的渐入，地平线附近自然淡出。
         */
        float horizon = 0.40;
        float skyFade = smoothstep(horizon, horizon + 0.10, uv.y);
        if (skyFade < 0.001) discard;

        // h: 0（地平线）→ 1（天顶）
        float h = clamp((uv.y - horizon) / (1.0 - horizon), 0.0, 1.0);

        // x: 按宽高比拉伸，让帘幕横向自然
        float x = uv.x * (uResolution.x / max(1.0, uResolution.y));

        float t = uTime * 0.06;   // 全局流速（很慢）

        /**
         * ---------- 1. 帘幕轮廓（低频，决定大尺度起伏）----------
         *
         * 极光帘幕不是水平直线，而是有起伏的弧。
         * 用低频 fbm 生成「帘幕中心线的高度偏移」。
         */
        float shape = fbm(vec2(x * 0.45 + t * 0.5, 0.0));
        // 帘幕中心线：在 0.45 附近起伏 ±0.22
        float centerLine = 0.45 + (shape - 0.5) * 0.45;

        // 帘幕厚度
        float thickness = 0.34 + shape * 0.14;

        /**
         * 帘幕遮罩：以 centerLine 为中心的带状区域，
         * 下沿锐利、上沿柔和（真实极光就是这样）。
         */
        float below = h - centerLine;
        float mask;
        if (below < 0.0) {
            // 下沿：快速衰减（锐利边缘）
            mask = 1.0 - smoothstep(0.0, thickness * 0.45, -below);
        } else {
            // 上沿：缓慢衰减（柔和渐隐）
            mask = 1.0 - smoothstep(0.0, thickness, below);
        }
        mask = pow(clamp(mask, 0.0, 1.0), 1.3);

        /**
         * ---------- 2. 垂直细丝（极光的标志性特征）----------
         *
         * 用「沿 x 的高频噪声 + 时间漂移」生成，
         * 每个 x 位置的细丝强度不同 → 自然的粗细不均。
         *
         * 关键：噪声的 y 输入要很小（细丝是垂直的，
         * 沿高度方向几乎不变），否则会变成斑块。
         */
        float strandNoise = fbm(vec2(x * 26.0 + t * 2.2, h * 0.35));
        float strandNoise2 = fbm(vec2(x * 52.0 - t * 3.1, h * 0.2));

        // 细丝强度：两个尺度叠加
        float strands = strandNoise * 0.6 + strandNoise2 * 0.4;

        /**
         * 提升对比：让细丝之间有明显的暗间隙。
         * 用 smoothstep 压暗低值区。
         */
        strands = smoothstep(0.28, 0.78, strands);
        // 再乘一个缓慢起伏的包络，避免整条帘幕亮度均匀
        strands *= 0.55 + 0.45 * fbm(vec2(x * 5.0 + t * 0.8, 0.0));

        /**
         * ---------- 3. 合成 ----------
         */
        float aurora = mask * strands;

        // 地平线柔和淡出（不用 discard，避免硬边）
        aurora *= skyFade;

        /**
         * 亮度提升：之前太暗（几乎看不见）。
         */
        aurora *= 2.2;

        if (aurora < 0.004) discard;

        /**
         * ---------- 4. 颜色 ----------
         * 按高度分层，另外下沿加洋红底边。
         */
        float mixAB = smoothstep(0.25, 0.62, h);
        float mixBC = smoothstep(0.62, 1.0, h);

        vec3 col = mix(uColorA, uColorB, mixAB);
        col = mix(col, uColorC, mixBC * 0.85);

        // 帘幕下沿的洋红（真实极光常见）
        float bottomEdge = 1.0 - smoothstep(0.0, 0.14, abs(below) + 0.02);
        col += vec3(0.5, 0.06, 0.28) * bottomEdge * 0.45;

        // 亮度
        col *= 0.7 + aurora * 1.8;
        col *= uIntensity;

        float alpha = aurora * uIntensity * 0.95;

        gl_FragColor = vec4(col * alpha, alpha);
    }
`;

let auroraMesh = null;
let auroraMat = null;

export function createAurora(parent) {
    const geo = new THREE.PlaneGeometry(2, 2);

    auroraMat = new THREE.ShaderMaterial({
        vertexShader,
        fragmentShader,
        uniforms: {
            uTime: { value: 0 },
            uIntensity: { value: 1.0 },
            uColorA: { value: new THREE.Color(0x18ff96) },
            uColorB: { value: new THREE.Color(0x2ad4ff) },
            uColorC: { value: new THREE.Color(0xc44cff) },
            uResolution: { value: new THREE.Vector2(1920, 1080) },
        },
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
    });

    auroraMesh = new THREE.Mesh(geo, auroraMat);
    auroraMesh.renderOrder = -1000;
    auroraMesh.frustumCulled = false;
    parent.add(auroraMesh);

    updateAuroraResolution(window.innerWidth, window.innerHeight);
    return auroraMesh;
}

export function updateAuroraResolution(w, h) {
    if (auroraMat) auroraMat.uniforms.uResolution.value.set(w, h);
}

export function updateAurora(time, morph = 0) {
    if (!auroraMat) return;
    auroraMat.uniforms.uTime.value = time;
    auroraMat.uniforms.uIntensity.value = 1.0 - morph * 0.5;
}

export function setAuroraColors(theme) {
    if (!auroraMat) return;
    const map = {
        green: [0x18ff96, 0x2ad4ff, 0xc44cff],
        white: [0x8ff0ff, 0x6ec8ff, 0xd8a8ff],
        red: [0x2effa0, 0x2ad4ff, 0xff4c7a],
        gold: [0x6effb8, 0xffd166, 0xff7a2c],
        blue: [0x18ff96, 0x2a7fff, 0x9a4cff],
        rose: [0x4effc0, 0xff7ac0, 0xc44cff],
    };
    const c = map[theme] || map.green;
    auroraMat.uniforms.uColorA.value.setHex(c[0]);
    auroraMat.uniforms.uColorB.value.setHex(c[1]);
    auroraMat.uniforms.uColorC.value.setHex(c[2]);
}

export function auroraStats() {
    return {
        exists: !!auroraMesh,
        intensity: auroraMat ? auroraMat.uniforms.uIntensity.value : 0,
    };
}
