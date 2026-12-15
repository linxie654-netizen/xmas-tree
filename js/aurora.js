/**
 * 极光（Aurora Borealis）。
 *
 * 实现方式：一个跟随相机的「天空盒四边形」，
 * 用 fragment shader 程序化生成极光带。
 *
 * 为什么不用球体：
 * 球体几何在 y 方向有顶点接缝，`discard` 会在接缝处产生
 * 水平硬边（实测截图里画面被切成两半）。
 * 用一个始终正对相机的平面 + 射线方向重建，完全无接缝。
 *
 * 极光的视觉特征（参考真实极光照片）：
 *  - 垂直帘幕状光带，底部亮、顶部渐隐
 *  - 青绿 / 翠绿为主色，边缘带紫红
 *  - 缓慢流动、呼吸、摇曳
 *  - 叠加在星空之上，不遮挡前面的树
 *
 * 全部在 GPU 算，CPU 每帧只写 1 个 uniform（uTime）。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js';

const vertexShader = /* glsl */ `
    varying vec2 vUv;

    void main() {
        vUv = uv;
        /**
         * 全屏四边形：把顶点直接放到裁剪空间的最远处（z=0.9999）。
         *
         * 这样它永远填满整个视野、永远在所有物体之后，
         * 不受相机位置/旋转影响，也不会有球体接缝。
         */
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

    /* ---- 2D 噪声 ---- */
    float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
    }

    float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
            mix(hash(i + vec2(0.0, 0.0)), hash(i + vec2(1.0, 0.0)), u.x),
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
        // 屏幕坐标 0..1
        vec2 uv = vUv;

        /**
         * 天空区域：屏幕上半部分（uv.y > 0.42 的部分）。
         * 用 smoothstep 做柔和过渡，避免硬边。
         */
        float skyMask = smoothstep(0.40, 0.62, uv.y);

        // 高度：0（地平线）到 1（天顶）
        float height = clamp((uv.y - 0.42) / 0.58, 0.0, 1.0);

        float flow = uTime * 0.045;

        /**
         * 噪声输入：用屏幕 x 坐标 + 高度。
         * 频率拉开，让帘幕有明显的垂直丝缕。
         */
        float x = uv.x * uResolution.x / max(1.0, uResolution.y);

        vec2 uv1 = vec2(x * 2.6 + flow, height * 3.2 - flow * 0.5);
        vec2 uv2 = vec2(x * 5.4 - flow * 1.3, height * 6.0 + flow * 0.35);
        vec2 uv3 = vec2(x * 9.0 + flow * 2.1, height * 9.0);

        float band1 = fbm(uv1);
        float band2 = fbm(uv2);
        float band3 = fbm(uv3);

        float curtain = band1 * 0.5 + band2 * 0.32 + band3 * 0.18;

        /**
         * 垂直衰减：极光在「中高空」最亮，天顶渐隐。
         * 用两个 smoothstep 相乘，形成一条水平亮带。
         */
        float lowFade = smoothstep(0.0, 0.22, height);       // 地平线附近淡出
        float highFade = 1.0 - smoothstep(0.55, 1.0, height); // 天顶淡出
        float vertical = lowFade * highFade;

        /**
         * 帘幕褶皱：垂直丝缕感。
         */
        float ripple = 0.45 + 0.55 * sin(x * 11.0 + flow * 6.0 + band1 * 9.0);

        float aurora = curtain * vertical * (0.4 + 0.6 * ripple);

        /**
         * 阈值：只保留强光部分。
         */
        aurora = smoothstep(0.12, 0.68, aurora);
        aurora *= skyMask;

        if (aurora < 0.002) discard;

        /**
         * 颜色分层（真实极光）：
         *  - 低处：翠绿
         *  - 中部：青蓝
         *  - 高处：紫红
         */
        float mixAB = smoothstep(0.1, 0.5, height);
        float mixBC = smoothstep(0.5, 0.9, height);

        vec3 col = mix(uColorA, uColorB, mixAB);
        col = mix(col, uColorC, mixBC * 0.85);

        col *= 0.5 + aurora * 1.6;
        col *= uIntensity * aurora;

        gl_FragColor = vec4(col, aurora * uIntensity * 0.9);
    }
`;

let auroraMesh = null;
let auroraMat = null;

/**
 * 创建极光层。
 * 用一个全屏四边形挂在相机上，永远填满视野，无接缝。
 */
export function createAurora(parent) {
    const geo = new THREE.PlaneGeometry(2, 2);

    auroraMat = new THREE.ShaderMaterial({
        vertexShader,
        fragmentShader,
        uniforms: {
            uTime: { value: 0 },
            uIntensity: { value: 1.0 },
            uColorA: { value: new THREE.Color(0x2effa0) },
            uColorB: { value: new THREE.Color(0x36c8ff) },
            uColorC: { value: new THREE.Color(0xb45cff) },
            uResolution: { value: new THREE.Vector2(1280, 720) },
        },
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
    });

    auroraMesh = new THREE.Mesh(geo, auroraMat);
    auroraMesh.renderOrder = -1000;   // 最先画（背景）
    auroraMesh.frustumCulled = false;
    parent.add(auroraMesh);

    updateAuroraResolution(window.innerWidth, window.innerHeight);
    return auroraMesh;
}

/** 窗口尺寸变化时更新 */
export function updateAuroraResolution(w, h) {
    if (auroraMat) auroraMat.uniforms.uResolution.value.set(w, h);
}

/** 每帧更新 */
export function updateAurora(time, morph = 0) {
    if (!auroraMat) return;
    auroraMat.uniforms.uTime.value = time;
    auroraMat.uniforms.uIntensity.value = 1.0 - morph * 0.55;
}

/** 主题切换时改极光配色 */
export function setAuroraColors(theme) {
    if (!auroraMat) return;
    const map = {
        green: [0x2effa0, 0x36c8ff, 0xb45cff],
        white: [0x9ff0ff, 0x7fd0ff, 0xd8b8ff],
        red: [0x4affa8, 0x36c8ff, 0xff5c8a],
        gold: [0x7effc0, 0xffd166, 0xff8a3c],
        blue: [0x2effa0, 0x3a8fff, 0x8a5cff],
        rose: [0x5effc8, 0xff8ac8, 0xc45cff],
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
