/**
 * 背景宇宙：三层视差星空 + 漂浮微尘 + 流星雨。
 *
 * 星空：三层（远/中/近）不同尺寸与频率，靠视差形成纵深感；
 *       每颗星独立呼吸闪烁 + 十字星芒 + 偶发强闪。
 *
 * 流星：对象池管理（预分配，不创建/销毁），每条流星是一个 Trail 点集，
 *       头部亮白、拖尾渐变、随速度拉长。分远/中/近三层，速度和亮度不同。
 *       散开模式下数量、频率、长度都提升（由 uIntensity 控制）。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js';

const TAU = Math.PI * 2;

/* ============================================================
 * 星空
 * ============================================================ */

const starVertex = /* glsl */ `
    attribute float aSize;
    attribute float aPhase;
    attribute float aFreq;
    attribute vec3  aTint;

    uniform float uTime;
    uniform float uPixelRatio;
    uniform float uScale;
    uniform float uBright;   // 散开时整体提亮

    varying vec3  vColor;
    varying float vAlpha;
    varying float vSpark;

    void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;

        // 呼吸闪烁
        float tw = 0.35 + 0.65 * sin(uTime * aFreq + aPhase);
        tw = pow(tw, 1.6);

        // 偶发强闪：极少数星会突然变亮
        float spark = pow(max(0.0, sin(uTime * aFreq * 0.37 + aPhase * 2.1)), 24.0);

        vColor = aTint;
        vAlpha = (0.28 + 0.72 * tw) * (1.0 + spark * 1.6) * uBright;
        vSpark = spark;

        gl_PointSize = aSize * uPixelRatio * uScale * (280.0 / max(1.0, -mv.z)) * (1.0 + spark * 0.8);
        gl_PointSize = clamp(gl_PointSize, 0.8, 18.0);
    }
`;

const starFragment = /* glsl */ `
    varying vec3  vColor;
    varying float vAlpha;
    varying float vSpark;

    void main() {
        vec2 uv = gl_PointCoord - vec2(0.5);
        float d = length(uv);
        if (d > 0.5) discard;

        // 十字星芒
        float cross = max(
            smoothstep(0.055, 0.0, abs(uv.x)) * smoothstep(0.5, 0.0, abs(uv.y)),
            smoothstep(0.055, 0.0, abs(uv.y)) * smoothstep(0.5, 0.0, abs(uv.x))
        );

        float core = smoothstep(0.5, 0.0, d);
        float alpha = (core * core * 0.92 + cross * (0.5 + vSpark)) * vAlpha;

        gl_FragColor = vec4(vColor * (1.0 + vSpark * 0.9), alpha);
    }
`;

const STAR_TINTS = [
    0xffffff, 0xdfe9ff, 0xa8c8ff, 0xfff0c0, 0xffd9a0, 0xbfffe8,
    0xffffff, 0xd8c8ff, 0xffc8e8, 0xffffff,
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
        const theta = Math.random() * TAU;
        const phi = Math.acos(2 * Math.random() - 1);
        const r = radiusMin + Math.random() * (radiusMax - radiusMin);

        positions[i3] = r * Math.sin(phi) * Math.cos(theta);
        positions[i3 + 1] = r * Math.sin(phi) * Math.sin(theta) * 0.62;
        positions[i3 + 2] = r * Math.cos(phi);

        // 尺寸差异明显：大部分小，少数很亮
        const big = Math.random() < 0.07;
        sizes[i] = (big ? 1.7 + Math.random() * 1.6 : 0.35 + Math.random() * 0.75) * sizeScale;
        phases[i] = Math.random() * TAU;
        freqs[i] = (0.4 + Math.random() * 2.0) * freqScale;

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
            uBright: { value: 1 },
        },
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    points.renderOrder = -10;
    return points;
}

/* ============================================================
 * 漂浮微尘（金/银/冰蓝/紫）
 * ============================================================ */

const moteVertex = /* glsl */ `
    attribute vec3  aTint;
    attribute float aSize;
    attribute float aPhase;
    attribute vec3  aVel;

    uniform float uTime;
    uniform float uPixelRatio;
    uniform float uBright;

    varying vec3  vColor;
    varying float vAlpha;

    void main() {
        vec3 p = position;
        // 缓慢上浮 + 循环
        p.y = mod(p.y + aVel.y * uTime + 45.0, 90.0) - 45.0;
        p.x += sin(uTime * 0.25 + aPhase) * 1.8 + aVel.x * uTime;
        p.z += cos(uTime * 0.22 + aPhase * 1.4) * 1.8 + aVel.z * uTime;
        p.x = mod(p.x + 65.0, 130.0) - 65.0;
        p.z = mod(p.z + 65.0, 130.0) - 65.0;

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;

        float tw = 0.4 + 0.6 * sin(uTime * 1.1 + aPhase * 3.0);
        vColor = aTint;
        vAlpha = (0.25 + 0.5 * tw) * uBright * smoothstep(80.0, 30.0, -mv.z);

        gl_PointSize = clamp(aSize * uPixelRatio * (260.0 / max(1.0, -mv.z)), 1.0, 22.0);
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

const MOTE_TINTS = [0xffd166, 0xffffff, 0xbfe8ff, 0xffe9a8, 0xdfe9ff, 0xd8b8ff];

function createMotes(count) {
    const positions = new Float32Array(count * 3);
    const tints = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const phases = new Float32Array(count);
    const vels = new Float32Array(count * 3);
    const color = new THREE.Color();

    for (let i = 0; i < count; i++) {
        const i3 = i * 3;
        positions[i3] = THREE.MathUtils.randFloatSpread(130);
        positions[i3 + 1] = THREE.MathUtils.randFloatSpread(90);
        positions[i3 + 2] = THREE.MathUtils.randFloatSpread(130);

        color.setHex(MOTE_TINTS[(Math.random() * MOTE_TINTS.length) | 0]);
        tints[i3] = color.r;
        tints[i3 + 1] = color.g;
        tints[i3 + 2] = color.b;

        sizes[i] = 0.5 + Math.random() * 1.8;
        phases[i] = Math.random() * TAU;
        vels[i3] = (Math.random() - 0.5) * 0.4;
        vels[i3 + 1] = 0.5 + Math.random() * 1.2;
        vels[i3 + 2] = (Math.random() - 0.5) * 0.4;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aTint', new THREE.BufferAttribute(tints, 3));
    geometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
    geometry.setAttribute('aVel', new THREE.BufferAttribute(vels, 3));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 130);

    const material = new THREE.ShaderMaterial({
        vertexShader: moteVertex,
        fragmentShader: moteFragment,
        uniforms: {
            uTime: { value: 0 },
            uPixelRatio: { value: 1 },
            uBright: { value: 1 },
        },
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    points.renderOrder = -9;
    return points;
}

/* ============================================================
 * 流星雨（对象池）
 * ============================================================ */

const meteorVertex = /* glsl */ `
    attribute float aAlpha;   // 头部 1 → 尾部 0
    attribute float aBright;
    attribute float aSize;

    uniform float uPixelRatio;

    varying float vAlpha;
    varying float vBright;

    void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;

        vAlpha = aAlpha;
        vBright = aBright;

        /**
         * 头部大、尾部细。
         *
         * 关键修正：之前头部尺寸 = depthSize(2.6~5.0) × isBig(1.5) × bright(1.3)
         * ≈ 最大 9.75，再乘 uPixelRatio 和 300/z 后变成几十像素，
         * 拖尾变成一条粗白蛇。
         *
         * 现在整体压到原来的 45%，头部最大约 4px，
         * 尾部 0.08 倍，配合 40 个点连成细光带。
         */
        float size = mix(0.08, 1.0, pow(aAlpha, 0.55)) * aSize * aBright * 0.45;
        gl_PointSize = clamp(size * uPixelRatio * (300.0 / max(1.0, -mv.z)), 1.0, 11.0);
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
        // 头部偏白，中段金色，尾部渐隐
        vec3 headCol = vec3(1.0, 0.99, 0.95);
        vec3 tailCol = vec3(1.0, 0.72, 0.36);
        vec3 col = mix(tailCol, headCol, vAlpha);

        /**
         * 尾部用更柔的衰减（pow 1.2 而不是 1.5），
         * 让点与点之间的重叠更自然，看起来是连续的光尾。
         */
        float alpha = pow(core, 1.2) * vAlpha * vBright;
        gl_FragColor = vec4(col * (0.8 + 1.7 * core), alpha);
    }
`;

/** 拖尾点数：越多越连续（40 点 × 26 条 = 1040 个顶点，开销可忽略） */
const TRAIL_LEN = 40;
const METEOR_TINTS = [
    [1.0, 0.92, 0.72],  // 金
    [1.0, 1.0, 1.0],    // 银白
    [0.75, 0.85, 1.0],  // 蓝
    [0.88, 0.78, 1.0],  // 紫
];

/**
 * 单条流星。预分配所有状态，reset() 复用，不创建新对象。
 */
class Meteor {
    constructor(trailPoints) {
        this.trailPoints = trailPoints;
        this.positions = new Float32Array(trailPoints * 3);
        this.alphas = new Float32Array(trailPoints);
        this.brights = new Float32Array(trailPoints);
        this.sizes = new Float32Array(trailPoints);

        for (let i = 0; i < trailPoints; i++) {
            const k = 1 - i / (trailPoints - 1);
            this.alphas[i] = k;
        }

        this.active = false;
        this.age = 0;
        this.life = 0;
        this.head = new THREE.Vector3();
        this.dir = new THREE.Vector3();
        this.speed = 0;
        this.length = 0;
        this.brightness = 1;
        this.size = 2.5;
        this.depth = 0;      // 0=远 1=中 2=近
    }

    /**
     * 重新激活。
     * @param {number} intensity 0=成型模式 1=散开模式（数量和速度都更强）
     */
    reset(intensity = 0) {
        /**
         * 起点：从画面上方的「穹顶」随机位置，而不是一条线。
         * 这样流星从各个方向斜着划过，不会全是同一个角度。
         */
        const spread = 160;
        const startX = THREE.MathUtils.randFloatSpread(spread);
        const startZ = THREE.MathUtils.randFloatSpread(spread * 0.7) - 15;
        const startY = 60 + Math.random() * 40;
        this.head.set(startX, startY, startZ);

        // 方向：主要向下，横向随机（0.9π 范围）
        const angle = (Math.random() - 0.5) * Math.PI * 0.95;
        this.dir.set(
            Math.sin(angle),
            -Math.cos(angle) * (0.85 + Math.random() * 0.3),
            (Math.random() - 0.5) * 0.55
        ).normalize();

        // 三层景深：远（慢、暗、小）/ 中 / 近（快、亮、大）
        const r = Math.random();
        this.depth = r < 0.4 ? 0 : r < 0.75 ? 1 : 2;
        const depthSpeed = [0.7, 1.05, 1.6][this.depth];
        const depthBright = [0.45, 0.65, 0.85][this.depth];
        const depthSize = [2.2, 3.0, 4.0][this.depth];

        // 偶发「大型流星」：又亮又长又快
        const isBig = Math.random() < 0.22 + intensity * 0.14;

        this.speed = (34 + Math.random() * 48) * depthSpeed * (1 + intensity * 0.35) * (isBig ? 2.0 : 1);
        // 拖尾更长，看起来才像流星而不是小亮点
        this.length = (16 + Math.random() * 22) * (1 + intensity * 0.55) * (isBig ? 2.3 : 1);
        this.brightness = (1.1 + Math.random() * 0.7) * depthBright * (isBig ? 2.2 : 1);
        this.size = depthSize * (isBig ? 1.5 : 1);
        this.life = 1.2 + Math.random() * 1.2 + (isBig ? 0.6 : 0);
        this.age = 0;
        this.active = true;

        for (let i = 0; i < this.trailPoints; i++) {
            this.brights[i] = this.brightness;
            this.sizes[i] = this.size;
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

        // 拖尾沿反方向铺开；前 0.3 秒逐渐拉长（避免一出现就满长）
        const grow = Math.min(1, this.age / 0.28);
        const len = this.length * grow;
        const n = this.trailPoints;
        const fade = 1 - Math.pow(this.age / this.life, 2.4);

        for (let i = 0; i < n; i++) {
            const k = i / (n - 1);
            const i3 = i * 3;
            this.positions[i3] = this.head.x - this.dir.x * len * k;
            this.positions[i3 + 1] = this.head.y - this.dir.y * len * k;
            this.positions[i3 + 2] = this.head.z - this.dir.z * len * k;
            this.alphas[i] = (1 - k) * fade;
        }
    }

    /** 把状态写进共享 buffer（对象池做法：所有流星共用一个 Points） */
    writeTo(posArr, alphaArr, brightArr, sizeArr, offset) {
        const n = this.trailPoints;
        for (let i = 0; i < n; i++) {
            const dst = offset + i;
            const d3 = dst * 3;
            const s3 = i * 3;
            if (this.active) {
                posArr[d3] = this.positions[s3];
                posArr[d3 + 1] = this.positions[s3 + 1];
                posArr[d3 + 2] = this.positions[s3 + 2];
                alphaArr[dst] = this.alphas[i];
            } else {
                alphaArr[dst] = 0;
            }
            brightArr[dst] = this.brights[i];
            sizeArr[dst] = this.sizes[i];
        }
    }
}

function createMeteorSystem(maxMeteors) {
    const total = maxMeteors * TRAIL_LEN;

    const positions = new Float32Array(total * 3);
    const alphas = new Float32Array(total);
    const brights = new Float32Array(total);
    const sizes = new Float32Array(total);

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aAlpha', new THREE.BufferAttribute(alphas, 1));
    geometry.setAttribute('aBright', new THREE.BufferAttribute(brights, 1));
    geometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 400);

    const material = new THREE.ShaderMaterial({
        vertexShader: meteorVertex,
        fragmentShader: meteorFragment,
        uniforms: { uPixelRatio: { value: 1 } },
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    points.renderOrder = -8;

    // 对象池：预分配，永不新建
    const pool = [];
    for (let i = 0; i < maxMeteors; i++) pool.push(new Meteor(TRAIL_LEN));

    return { points, pool, geometry, TRAIL_LEN };
}

/* ============================================================
 * 对外 API
 * ============================================================ */

let farField = null;
let midField = null;
let nearField = null;
let motes = null;
let meteorSys = null;
let nextMeteorAt = 0;
/** 0=成型模式 1=散开模式，由 main.js 传入 */
let intensity = 0;

export function initSky(parent) {
    const P = CONFIG.particles;
    const stars = P.stars || 2000;

    const g = new THREE.Group();

    // 三层星空
    farField = createStarField(Math.round(stars * 0.5), 280, 460, 1.55, 0.5);
    midField = createStarField(Math.round(stars * 0.32), 180, 280, 1.0, 0.9);
    nearField = createStarField(Math.round(stars * 0.18), 110, 180, 0.72, 1.4);

    g.add(farField, midField, nearField);

    motes = createMotes(1100);
    g.add(motes);

    meteorSys = createMeteorSystem(P.meteors || 6);
    g.add(meteorSys.points);

    parent.add(g);
    return g;
}

export function updateSky(time, dt, pixelRatio, morph = 0) {
    // 散开模式强度：morph 0.55 以上开始增强
    intensity = Math.max(0, Math.min(1, (morph - 0.25) / 0.6));

    // 散开时整体提亮（星空更璀璨）
    const bright = 1 + intensity * 0.55;

    if (farField) {
        farField.material.uniforms.uTime.value = time;
        farField.material.uniforms.uPixelRatio.value = pixelRatio;
        farField.material.uniforms.uBright.value = bright * 0.9;
    }
    if (midField) {
        midField.material.uniforms.uTime.value = time;
        midField.material.uniforms.uPixelRatio.value = pixelRatio;
        midField.material.uniforms.uBright.value = bright;
        midField.rotation.y = time * 0.004;
    }
    if (nearField) {
        nearField.material.uniforms.uTime.value = time;
        nearField.material.uniforms.uPixelRatio.value = pixelRatio;
        nearField.material.uniforms.uBright.value = bright * 1.1;
        nearField.rotation.y = -time * 0.007;
    }
    if (motes) {
        motes.material.uniforms.uTime.value = time;
        motes.material.uniforms.uPixelRatio.value = pixelRatio;
        motes.material.uniforms.uBright.value = 1 + intensity * 0.7;
    }

    // ---- 流星调度（对象池） ----
    if (!meteorSys) return;

    nextMeteorAt -= dt;
    if (nextMeteorAt <= 0) {
        /**
         * 一次可能放多条：树状态偶尔来 1~2 条，散开状态成片来。
         * 池子里有多少空闲就放多少，不 new。
         */
        const burst = intensity > 0.4
            ? 1 + Math.floor(Math.random() * 3)   // 散开：1~3 条一起
            : Math.random() < 0.35 ? 2 : 1;       // 树状态：偶尔两条

        let spawned = 0;
        for (let k = 0; k < burst; k++) {
            const idle = meteorSys.pool.find((m) => !m.active);
            if (!idle) break;
            idle.reset(intensity);
            spawned++;
        }

        /**
         * 生成间隔：
         *  - 成型模式 0.35~1.1 秒（背景一直有流星划过，但不抢戏）
         *  - 散开模式 0.08~0.35 秒（密集流星雨）
         */
        const baseMin = 0.35 - intensity * 0.27;
        const baseMax = 1.1 - intensity * 0.75;
        nextMeteorAt = baseMin + Math.random() * (baseMax - baseMin);
    }

    const { geometry, pool, TRAIL_LEN: TL } = meteorSys;
    const posAttr = geometry.getAttribute('position');
    const alphaAttr = geometry.getAttribute('aAlpha');
    const brightAttr = geometry.getAttribute('aBright');
    const sizeAttr = geometry.getAttribute('aSize');

    for (let m = 0; m < pool.length; m++) {
        const meteor = pool[m];
        meteor.update(dt);
        meteor.writeTo(
            posAttr.array,
            alphaAttr.array,
            brightAttr.array,
            sizeAttr.array,
            m * TL
        );
    }

    posAttr.needsUpdate = true;
    alphaAttr.needsUpdate = true;
    brightAttr.needsUpdate = true;
    sizeAttr.needsUpdate = true;

    meteorSys.points.material.uniforms.uPixelRatio.value = pixelRatio;
}

export function skyStats() {
    return {
        stars:
            (farField?.geometry.getAttribute('position').count || 0) +
            (midField?.geometry.getAttribute('position').count || 0) +
            (nearField?.geometry.getAttribute('position').count || 0),
        motes: motes?.geometry.getAttribute('position').count || 0,
        meteors: meteorSys?.pool.length || 0,
        activeMeteors: meteorSys ? meteorSys.pool.filter((m) => m.active).length : 0,
        intensity: +intensity.toFixed(2),
    };
}
