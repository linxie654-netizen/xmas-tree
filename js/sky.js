/**
 * 背景宇宙：多层星空 + 漂浮微尘 + 流星雨。
 *
 * 三层星空（远/中/近）用不同尺寸和闪烁频率，靠视差形成纵深感。
 * 流星是一个独立的 Points 系统，在 CPU 里维护少量状态（最多 8 条），
 * 每条流星的头部/拖尾用顶点属性 + 着色器画出来。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js';

/* ============ 星空 ============ */

const starVertex = /* glsl */ `
    attribute float aSize;
    attribute float aPhase;
    attribute float aFreq;
    attribute vec3  aTint;

    uniform float uTime;
    uniform float uPixelRatio;
    uniform float uScale;

    varying vec3  vColor;
    varying float vAlpha;

    void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;

        // 呼吸式闪烁：每颗星独立频率与相位
        float tw = 0.35 + 0.65 * sin(uTime * aFreq + aPhase);
        tw = pow(tw, 1.6);          // 让暗的部分更暗，闪烁更明显

        vColor = aTint;
        vAlpha = 0.25 + 0.75 * tw;

        gl_PointSize = aSize * uPixelRatio * uScale * (280.0 / max(1.0, -mv.z));
        gl_PointSize = clamp(gl_PointSize, 0.8, 14.0);
    }
`;

const starFragment = /* glsl */ `
    varying vec3  vColor;
    varying float vAlpha;

    void main() {
        vec2 uv = gl_PointCoord - vec2(0.5);
        float d = length(uv);
        if (d > 0.5) discard;

        // 十字光芒：横竖各一条亮带
        float cross = max(
            smoothstep(0.06, 0.0, abs(uv.x)) * smoothstep(0.5, 0.0, abs(uv.y)),
            smoothstep(0.06, 0.0, abs(uv.y)) * smoothstep(0.5, 0.0, abs(uv.x))
        );

        float core = smoothstep(0.5, 0.0, d);
        float alpha = (core * core * 0.9 + cross * 0.55) * vAlpha;

        gl_FragColor = vec4(vColor, alpha);
    }
`;

const STAR_TINTS = [
    0xffffff, 0xdfe9ff, 0xa8c8ff, 0xfff0c0, 0xffd9a0, 0xbfffe8, 0xffffff,
];

function createStarField(count, radiusMin, radiusMax, sizeScale, freqScale) {
    const positions = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const phases = new Float32Array(count);
    const freqs = new Float32Array(count);
    const tints = new Float32Array(count * 3);

    const color = new THREE.Color();

    for (let i = 0; i < count; i++) {
        const i3 = i * 3;
        // 球壳取点，压扁一点更像星空背景
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        const r = radiusMin + Math.random() * (radiusMax - radiusMin);

        positions[i3] = r * Math.sin(phi) * Math.cos(theta);
        positions[i3 + 1] = r * Math.sin(phi) * Math.sin(theta) * 0.62;
        positions[i3 + 2] = r * Math.cos(phi);

        // 尺寸差异明显：大部分很小，少数很亮
        const big = Math.random() < 0.06;
        sizes[i] = (big ? 1.6 + Math.random() * 1.4 : 0.35 + Math.random() * 0.7) * sizeScale;
        phases[i] = Math.random() * Math.PI * 2;
        freqs[i] = (0.4 + Math.random() * 1.8) * freqScale;

        color.setHex(STAR_TINTS[(Math.random() * STAR_TINTS.length) | 0]);
        tints[i3] = color.r;
        tints[i3 + 1] = color.g;
        tints[i3 + 2] = color.b;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
    geometry.setAttribute('aFreq', new THREE.BufferAttribute(freqs, 1));
    geometry.setAttribute('aTint', new THREE.BufferAttribute(tints, 3));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), radiusMax * 1.2);

    const material = new THREE.ShaderMaterial({
        vertexShader: starVertex,
        fragmentShader: starFragment,
        uniforms: {
            uTime: { value: 0 },
            uPixelRatio: { value: 1 },
            uScale: { value: 1 },
        },
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    return points;
}

/* ============ 漂浮微尘（金/银/冰蓝） ============ */

const moteVertex = /* glsl */ `
    attribute vec3  aTint;
    attribute float aSize;
    attribute float aPhase;
    attribute vec3  aVel;

    uniform float uTime;
    uniform float uPixelRatio;

    varying vec3  vColor;
    varying float vAlpha;

    void main() {
        // 缓慢上浮 + 横向漂移，超出范围就回到底部（用 mod 保持连续）
        vec3 p = position;
        p.y = mod(p.y + aVel.y * uTime + 40.0, 80.0) - 40.0;
        p.x += sin(uTime * 0.25 + aPhase) * 1.6 + aVel.x * uTime;
        p.z += cos(uTime * 0.22 + aPhase * 1.4) * 1.6 + aVel.z * uTime;
        // x/z 也做循环，避免粒子全部飘走
        p.x = mod(p.x + 60.0, 120.0) - 60.0;
        p.z = mod(p.z + 60.0, 120.0) - 60.0;

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;

        float tw = 0.4 + 0.6 * sin(uTime * 1.1 + aPhase * 3.0);
        vColor = aTint;
        vAlpha = (0.25 + 0.5 * tw) * smoothstep(70.0, 30.0, -mv.z);

        gl_PointSize = clamp(aSize * uPixelRatio * (260.0 / max(1.0, -mv.z)), 1.0, 20.0);
    }
`;

const moteFragment = /* glsl */ `
    varying vec3  vColor;
    varying float vAlpha;

    void main() {
        vec2 uv = gl_PointCoord - vec2(0.5);
        float d = length(uv);
        if (d > 0.5) discard;
        float core = smoothstep(0.5, 0.0, d);
        gl_FragColor = vec4(vColor, pow(core, 1.8) * vAlpha);
    }
`;

const MOTE_TINTS = [0xffd166, 0xffffff, 0xbfe8ff, 0xffe9a8, 0xdfe9ff];

function createMotes(count) {
    const positions = new Float32Array(count * 3);
    const tints = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const phases = new Float32Array(count);
    const vels = new Float32Array(count * 3);
    const color = new THREE.Color();

    for (let i = 0; i < count; i++) {
        const i3 = i * 3;
        positions[i3] = THREE.MathUtils.randFloatSpread(120);
        positions[i3 + 1] = THREE.MathUtils.randFloatSpread(80);
        positions[i3 + 2] = THREE.MathUtils.randFloatSpread(120);

        color.setHex(MOTE_TINTS[(Math.random() * MOTE_TINTS.length) | 0]);
        tints[i3] = color.r;
        tints[i3 + 1] = color.g;
        tints[i3 + 2] = color.b;

        sizes[i] = 0.5 + Math.random() * 1.6;
        phases[i] = Math.random() * Math.PI * 2;
        vels[i3] = (Math.random() - 0.5) * 0.35;
        vels[i3 + 1] = 0.5 + Math.random() * 1.1;
        vels[i3 + 2] = (Math.random() - 0.5) * 0.35;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aTint', new THREE.BufferAttribute(tints, 3));
    geometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
    geometry.setAttribute('aVel', new THREE.BufferAttribute(vels, 3));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 120);

    const material = new THREE.ShaderMaterial({
        vertexShader: moteVertex,
        fragmentShader: moteFragment,
        uniforms: {
            uTime: { value: 0 },
            uPixelRatio: { value: 1 },
        },
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    return points;
}

/* ============ 流星雨 ============ */

const meteorVertex = /* glsl */ `
    attribute float aAlpha;   // 头部 1 → 尾部 0
    attribute float aBright;

    uniform float uPixelRatio;

    varying float vAlpha;
    varying float vBright;

    void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;

        vAlpha = aAlpha;
        vBright = aBright;

        // 头部大、尾部细
        float size = mix(0.9, 4.2, aAlpha) * aBright;
        gl_PointSize = clamp(size * uPixelRatio * (300.0 / max(1.0, -mv.z)), 1.0, 30.0);
    }
`;

const meteorFragment = /* glsl */ `
    varying float vAlpha;
    varying float vBright;

    void main() {
        vec2 uv = gl_PointCoord - vec2(0.5);
        float d = length(uv);
        if (d > 0.5) discard;

        float core = smoothstep(0.5, 0.0, d);
        // 亮头偏白，拖尾偏金
        vec3 col = mix(vec3(1.0, 0.82, 0.45), vec3(1.0, 0.98, 0.9), vAlpha);
        gl_FragColor = vec4(col * (0.8 + 1.6 * core), pow(core, 1.5) * vAlpha * vBright);
    }
`;

/** 一条流星的参数与粒子缓冲 */
class Meteor {
    constructor(trailPoints) {
        this.trail = trailPoints;
        this.positions = new Float32Array(trailPoints * 3);
        this.alphas = new Float32Array(trailPoints);
        this.brights = new Float32Array(trailPoints);

        for (let i = 0; i < trailPoints; i++) {
            const k = 1 - i / (trailPoints - 1); // 1 → 0
            this.alphas[i] = k;
            this.brights[i] = 1;
        }

        this.active = false;
        this.age = 0;
        this.life = 0;
        this.head = new THREE.Vector3();
        this.dir = new THREE.Vector3();
        this.speed = 0;
        this.length = 0;
        this.brightness = 1;
    }

    reset() {
        // 从屏幕上方不同方向划过：起点在顶部附近，方向随机向下
        const startX = THREE.MathUtils.randFloatSpread(150);
        const startZ = THREE.MathUtils.randFloatSpread(90) - 20;
        const startY = 55 + Math.random() * 25;

        this.head.set(startX, startY, startZ);

        // 方向：主要向下，横向随机
        const angle = (Math.random() - 0.5) * Math.PI * 0.9;
        this.dir.set(Math.sin(angle), -Math.cos(angle), (Math.random() - 0.5) * 0.5).normalize();

        // 速度 / 长度 / 亮度随机
        const fast = Math.random() < 0.22;      // 偶尔来一颗特别亮的
        this.speed = fast ? 90 + Math.random() * 50 : 35 + Math.random() * 45;
        this.length = fast ? 26 + Math.random() * 16 : 10 + Math.random() * 14;
        this.brightness = fast ? 2.4 + Math.random() * 0.8 : 0.85 + Math.random() * 0.7;
        this.life = 0.9 + Math.random() * 0.9;
        this.age = 0;
        this.active = true;

        for (let i = 0; i < this.brights.length; i++) {
            this.brights[i] = this.brightness;
        }
    }

    update(dt) {
        if (!this.active) return;
        this.age += dt;
        if (this.age > this.life) {
            this.active = false;
            return;
        }

        this.head.addScaledVector(this.dir, this.speed * dt);

        // 拖尾：沿反方向铺开，随时间略微拉长
        const grow = Math.min(1, this.age / 0.35);
        const len = this.length * grow;
        const n = this.alphas.length;

        for (let i = 0; i < n; i++) {
            const k = i / (n - 1);
            const i3 = i * 3;
            this.positions[i3] = this.head.x - this.dir.x * len * k;
            this.positions[i3 + 1] = this.head.y - this.dir.y * len * k;
            this.positions[i3 + 2] = this.head.z - this.dir.z * len * k;

            // 生命末期整体淡出
            const fade = 1 - Math.pow(this.age / this.life, 2.2);
            this.alphas[i] = (1 - k) * fade;
        }
    }
}

function createMeteors(count) {
    const TRAIL = 26;               // 每条流星 26 个点
    const total = count * TRAIL;

    const positions = new Float32Array(total * 3);
    const alphas = new Float32Array(total);
    const brights = new Float32Array(total);

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aAlpha', new THREE.BufferAttribute(alphas, 1));
    geometry.setAttribute('aBright', new THREE.BufferAttribute(brights, 1));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 300);

    const material = new THREE.ShaderMaterial({
        vertexShader: meteorVertex,
        fragmentShader: meteorFragment,
        uniforms: {
            uPixelRatio: { value: 1 },
        },
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;

    const meteors = [];
    for (let i = 0; i < count; i++) meteors.push(new Meteor(TRAIL));

    return { points, meteors, trail: TRAIL, geometry };
}

/* ============ 对外 API ============ */

let farField = null;
let midField = null;
let nearField = null;
let motes = null;
let meteorSystem = null;
let nextMeteorAt = 0;

export function initSky(parent) {
    const P = CONFIG.particles;
    const stars = P.stars || 2000;

    const g = new THREE.Group();

    // 三层星空：远（多、小、慢）/ 中 / 近（少、大、快）
    farField = createStarField(Math.round(stars * 0.5), 260, 420, 1.5, 0.5);
    midField = createStarField(Math.round(stars * 0.32), 170, 260, 1.0, 0.9);
    nearField = createStarField(Math.round(stars * 0.18), 110, 170, 0.7, 1.4);

    g.add(farField, midField, nearField);

    // 漂浮微尘
    motes = createMotes(900);
    g.add(motes);

    // 流星
    meteorSystem = createMeteors(P.meteors || 6);
    g.add(meteorSystem.points);

    parent.add(g);
    return g;
}

export function updateSky(time, dt, pixelRatio) {
    if (farField) {
        farField.material.uniforms.uTime.value = time;
        farField.material.uniforms.uPixelRatio.value = pixelRatio;
    }
    if (midField) {
        midField.material.uniforms.uTime.value = time;
        midField.material.uniforms.uPixelRatio.value = pixelRatio;
        midField.rotation.y = time * 0.004;
    }
    if (nearField) {
        nearField.material.uniforms.uTime.value = time;
        nearField.material.uniforms.uPixelRatio.value = pixelRatio;
        nearField.rotation.y = -time * 0.007;
    }
    if (motes) {
        motes.material.uniforms.uTime.value = time;
        motes.material.uniforms.uPixelRatio.value = pixelRatio;
    }

    // ---- 流星调度 ----
    if (!meteorSystem) return;

    nextMeteorAt -= dt;
    if (nextMeteorAt <= 0) {
        const idle = meteorSystem.meteors.find((m) => !m.active);
        if (idle) idle.reset();
        // 下一颗在 0.8~3.2 秒后（偶尔连发）
        nextMeteorAt = 0.8 + Math.random() * 2.4;
    }

    const { geometry, meteors, trail } = meteorSystem;
    const pos = geometry.getAttribute('position');
    const alp = geometry.getAttribute('aAlpha');
    const bri = geometry.getAttribute('aBright');

    for (let m = 0; m < meteors.length; m++) {
        const meteor = meteors[m];
        meteor.update(dt);

        const base = m * trail;
        for (let i = 0; i < trail; i++) {
            const src = i * 3;
            const dst = (base + i) * 3;
            pos.array[dst] = meteor.positions[src];
            pos.array[dst + 1] = meteor.positions[src + 1];
            pos.array[dst + 2] = meteor.positions[src + 2];
            alp.array[base + i] = meteor.active ? meteor.alphas[i] : 0;
            bri.array[base + i] = meteor.brights[i];
        }
    }

    pos.needsUpdate = true;
    alp.needsUpdate = true;
    bri.needsUpdate = true;

    geometry.getAttribute('aAlpha').needsUpdate = true;
    geometry.getAttribute('aBright').needsUpdate = true;

    meteorSystem.points.material.uniforms.uPixelRatio.value = pixelRatio;
}

export function skyStats() {
    return {
        stars:
            (farField?.geometry.getAttribute('position').count || 0) +
            (midField?.geometry.getAttribute('position').count || 0) +
            (nearField?.geometry.getAttribute('position').count || 0),
        motes: motes?.geometry.getAttribute('position').count || 0,
        meteors: meteorSystem?.meteors.length || 0,
        activeMeteors: meteorSystem ? meteorSystem.meteors.filter((m) => m.active).length : 0,
    };
}
