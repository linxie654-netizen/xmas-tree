/**
 * 圣诞树：顶部五角星 + 礼物盒 + 地面光雾。
 *
 * 树身星尘 / 金色螺旋 / 装饰球 / 微尘 / 内部辉光 全部由 particles-gpu.js 的
 * GPU 着色器驱动（见那边的注释），这里只保留「必须是真的 Mesh」的部分：
 *  - 五角星（真实 ExtrudeGeometry 五角星，不是贴图）
 *  - 礼物盒
 *  - 地面光晕
 *
 * 星星在散开时也会保留（缩到视觉中心），并始终置于最上层不被遮挡。
 */
import * as THREE from 'three';
import { CONFIG, STATE, currentTheme } from './config.js';
import { mainGroup, camera, clock } from './scene.js';
import { initParticleSystem, refreshParticleColors } from './particles-gpu.js';

let star = null;
let starGlow = null;
let starHalo = null;
let starSparkle = null;
let starOrbit = null;      // 绕星旋转的金色粒子
let groundGlow = null;
let groundReflection = null;
let giftGroup = null;

/**
 * 星星位置。
 *
 * 关键：必须和树尖拉开距离，同时不能撞到顶部标题。
 *
 * 树高 24，树尖在 y = 12；螺旋顶端到 t=0.90 约 y = 10.8。
 * 星星下尖角 = STAR_HOME.y - 1.72×1.45 ≈ STAR_HOME.y - 2.5
 *
 * 取 +2.6（y = 14.6）：
 *  - 下尖角在 y ≈ 12.1，和树尖（12）留出 0.1 空隙（视觉上紧邻但不相碰）
 *  - 上尖角在 y ≈ 17.1，仍在标题下方，不会重叠
 */
const STAR_GAP = 2.6;
const STAR_HOME = new THREE.Vector3(0, CONFIG.particles.treeHeight / 2 + STAR_GAP, 0);

export function createTree() {
    initParticleSystem(mainGroup);
    createStar();
    createGifts();
    createGroundGlow();
}

/* ============================================================
 * 顶部五角星
 * ============================================================ */

function createStar() {
    // ---- 真实五角星几何 ----
    const shape = new THREE.Shape();
    const points = 5;
    const outer = 1.72;
    const inner = 0.72;
    for (let i = 0; i < points * 2; i++) {
        const angle = (i * Math.PI) / points + Math.PI / 2;
        const r = i % 2 === 0 ? outer : inner;
        const x = Math.cos(angle) * r;
        const y = Math.sin(angle) * r;
        if (i === 0) shape.moveTo(x, y);
        else shape.lineTo(x, y);
    }
    shape.closePath();

    const geometry = new THREE.ExtrudeGeometry(shape, {
        depth: 0.5,
        bevelEnabled: true,
        bevelThickness: 0.16,
        bevelSize: 0.16,
        bevelSegments: 3,
    });
    geometry.center();

    /**
     * 五角星材质：饱和金黄 + 自发光感。
     *
     * 颜色选择说明：
     *  - 0xffd24a 是标准金黄，足够亮但不过曝
     *  - 用 Basic 材质（不受灯光影响，任何角度都亮）
     *  - toneMapped: false 保留原始色彩，不被 ACES 压暗
     */
    const material = new THREE.MeshBasicMaterial({
        color: 0xffd24a,
        toneMapped: false,
    });

    star = new THREE.Mesh(geometry, material);
    star.position.copy(STAR_HOME);
    star.scale.setScalar(1.45);
    star.renderOrder = 999;
    material.depthTest = false;
    mainGroup.add(star);

    const theme = currentTheme();

    /**
     * 内层光晕：紧贴星星轮廓。
     *
     * 关键修正：之前 scale 15，光晕半径比星星本身大 7 倍，
     * 直接糊住了树尖上半段（这是「上半段发白」的真正元凶）。
     * 现在收到 6.5，只是星星周围一圈柔光。
     */
    starGlow = new THREE.Sprite(
        new THREE.SpriteMaterial({
            map: makeGlowTexture(),
            color: 0xffd76a,          // 金黄，不是主题白
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            depthTest: false,
            opacity: 0.6,
        })
    );
    starGlow.scale.setScalar(6.5);
    starGlow.position.copy(STAR_HOME);
    starGlow.renderOrder = 998;
    mainGroup.add(starGlow);

    // ---- 外层光环：更大的柔和光晕，很淡 ----
    starHalo = new THREE.Sprite(
        new THREE.SpriteMaterial({
            map: makeGlowTexture(),
            color: 0xffc93c,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            depthTest: false,
            opacity: 0.16,
        })
    );
    starHalo.scale.setScalar(15);
    starHalo.position.copy(STAR_HOME);
    starHalo.renderOrder = 997;
    mainGroup.add(starHalo);

    // ---- 闪耀脉冲 ----
    starSparkle = new THREE.Sprite(
        new THREE.SpriteMaterial({
            map: makeGlowTexture(),
            color: 0xffffff,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            depthTest: false,
            opacity: 0,
        })
    );
    starSparkle.scale.setScalar(1);
    starSparkle.position.copy(STAR_HOME);
    starSparkle.renderOrder = 1000;
    starSparkle.userData = { active: false, age: 0 };
    mainGroup.add(starSparkle);

    // ---- 绕星旋转的金色粒子 ----
    createStarOrbit();
}

/**
 * 星星周围的旋转金尘。
 * 用独立的小 Points（几十个粒子），围绕星星做 3D 轨道运动。
 */
function createStarOrbit() {
    const COUNT = 60;
    const pos = new Float32Array(COUNT * 3);
    const params = new Float32Array(COUNT * 3); // radius, speed, phase

    for (let i = 0; i < COUNT; i++) {
        const i3 = i * 3;
        params[i3] = 2.2 + Math.random() * 3.4;         // 轨道半径
        params[i3 + 1] = 0.5 + Math.random() * 1.2;     // 角速度
        params[i3 + 2] = Math.random() * Math.PI * 2;   // 相位
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geometry.setAttribute('aOrbit', new THREE.BufferAttribute(params, 3));
    geometry.boundingSphere = new THREE.Sphere(STAR_HOME, 10);

    const material = new THREE.ShaderMaterial({
        uniforms: {
            uTime: { value: 0 },
            uPixelRatio: { value: 1 },
            uColor: { value: new THREE.Color(currentTheme().light) },
        },
        vertexShader: /* glsl */ `
            attribute vec3 aOrbit;
            uniform float uTime;
            uniform float uPixelRatio;
            varying float vAlpha;

            void main() {
                float r = aOrbit.x;
                float speed = aOrbit.y;
                float ph = aOrbit.z;

                // 倾斜轨道，形成 3D 环绕感
                float a = uTime * speed + ph;
                vec3 p = vec3(
                    cos(a) * r,
                    sin(a * 1.6 + ph) * r * 0.42,
                    sin(a) * r
                );

                vec4 mv = modelViewMatrix * vec4(p, 1.0);
                gl_Position = projectionMatrix * mv;

                float tw = 0.45 + 0.55 * sin(uTime * 3.0 + ph * 2.0);
                vAlpha = tw * smoothstep(12.0, 2.0, -mv.z);
                gl_PointSize = clamp(1.6 * uPixelRatio * (280.0 / max(1.0, -mv.z)), 1.0, 12.0);
            }
        `,
        fragmentShader: /* glsl */ `
            uniform vec3 uColor;
            varying float vAlpha;
            void main() {
                vec2 uv = gl_PointCoord - vec2(0.5);
                float d = length(uv);
                if (d > 0.5) discard;
                float core = smoothstep(0.5, 0.0, d);
                gl_FragColor = vec4(uColor * (1.0 + core), pow(core, 1.6) * vAlpha);
            }
        `,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
    });

    starOrbit = new THREE.Points(geometry, material);
    starOrbit.frustumCulled = false;
    starOrbit.position.copy(STAR_HOME);
    starOrbit.renderOrder = 996;
    mainGroup.add(starOrbit);
}

let sparkleTimer = 1.5;
let starBoost = 0;   // 螺旋到达顶部时的增强（0~1）

/** 由 main.js 传入 morph，让星星在散开时缩到中心并保持可见 */
export function updateStar(dt, morph = 0) {
    if (!star) return;

    const t = clock.elapsedTime;

    // ---- 散开时星星下移到画面视觉中心（不撞标题） ----
    // 树高 24，星星在 y≈13.8；散开时相机看整个星云，
    // 星星要留在中心偏上但不遮标题，所以下移而不是上移。
    const targetY = STAR_HOME.y - morph * 2.6;
    star.position.y += (targetY - star.position.y) * (1 - Math.exp(-3 * dt));
    starGlow.position.copy(star.position);
    starHalo.position.copy(star.position);
    starSparkle.position.copy(star.position);
    starOrbit.position.copy(star.position);

    // ---- billboard + 自转 ----
    star.lookAt(camera.position);
    star.rotateZ(t * 0.32);

    // ---- 呼吸 + 螺旋增强 ----
    const breathe = 1 + 0.14 * Math.sin(t * 1.8);
    // 散开时略微缩小（避免抢走标题的视觉空间）
    const scaleBase = 1.45 * (1 - morph * 0.22);
    star.scale.setScalar(scaleBase * breathe * (1 + starBoost * 0.15));

    if (starGlow) {
        // 光晕跟着星星大小走，半径控制在星星的 4 倍以内，不糊树尖
        starGlow.scale.setScalar(6.5 * (1 + 0.1 * Math.sin(t * 1.5)) * (1 + starBoost * 0.2) * (1 - morph * 0.25));
        starGlow.material.opacity = 0.55 + 0.1 * Math.sin(t * 1.5);
    }
    if (starHalo) {
        starHalo.scale.setScalar(15 * (1 + 0.12 * Math.sin(t * 0.9 + 1)) * (1 + starBoost * 0.18) * (1 - morph * 0.3));
        starHalo.material.opacity = (0.15 + 0.06 * Math.sin(t * 0.9 + 1)) * (1 - morph * 0.3);
    }
    if (starOrbit) {
        starOrbit.material.uniforms.uTime.value = t;
        starOrbit.material.uniforms.uPixelRatio.value =
            mainGroup.parent ? 1 : 1; // 由 main 更新，这里保底
    }

    // ---- 定期闪耀脉冲 ----
    sparkleTimer -= dt;
    if (sparkleTimer <= 0) {
        sparkleTimer = 2.4 + Math.random() * 3.6;
        starSparkle.userData.active = true;
        starSparkle.userData.age = 0;
    }
    const sp = starSparkle.userData;
    if (sp.active) {
        sp.age += dt;
        const k = sp.age / 0.75;
        if (k >= 1) {
            sp.active = false;
            starSparkle.material.opacity = 0;
        } else {
            starSparkle.scale.setScalar(5 + k * 34);
            starSparkle.material.opacity = (1 - k) * 0.9;
        }
    }
}

/** 螺旋光带经过顶部时调用，让星星增强发光。 */
export function setStarBoost(v) {
    starBoost = Math.max(0, Math.min(1, v));
}

export function updateStarPixelRatio(pr) {
    if (starOrbit) starOrbit.material.uniforms.uPixelRatio.value = pr;
}

/* ============================================================
 * 礼物盒
 * ============================================================ */

function createGifts() {
    giftGroup = new THREE.Group();
    const palette = [0xff2d3a, 0x2f8bff, 0xffd166, 0x2f9b47, 0xff7ab8, 0xff9a3c];
    const ribbonMat = new THREE.MeshBasicMaterial({ color: 0xfff3c4, toneMapped: false });

    // 6 个盒子：围绕树底 360° 分布，从任何角度看都有
    const spots = [
        { a: 0.35, r: 6.6, s: 1.4, ry: 0.4 },
        { a: 1.55, r: 6.9, s: 1.15, ry: -0.5 },
        { a: 2.75, r: 6.2, s: 1.05, ry: 0.9 },
        { a: 3.85, r: 6.8, s: 1.25, ry: 0.2 },
        { a: 4.95, r: 6.4, s: 0.95, ry: -0.85 },
        { a: 5.95, r: 7.1, s: 1.1, ry: 0.6 },
    ];

    const baseY = -CONFIG.particles.treeHeight / 2;

    spots.forEach((spot, i) => {
        const size = spot.s;
        const x = Math.cos(spot.a) * spot.r;
        const z = Math.sin(spot.a) * spot.r;

        const box = new THREE.Mesh(
            new THREE.BoxGeometry(size, size * 0.82, size),
            new THREE.MeshBasicMaterial({
                color: new THREE.Color(palette[i % palette.length]).multiplyScalar(0.82),
                toneMapped: false,
            })
        );
        box.position.set(x, baseY + size * 0.41, z);
        box.rotation.y = spot.ry;
        giftGroup.add(box);

        // 十字丝带
        const ribbonA = new THREE.Mesh(
            new THREE.BoxGeometry(size * 0.16, size * 0.84, size * 1.02),
            ribbonMat
        );
        const ribbonB = new THREE.Mesh(
            new THREE.BoxGeometry(size * 1.02, size * 0.84, size * 0.16),
            ribbonMat
        );
        ribbonA.position.copy(box.position);
        ribbonB.position.copy(box.position);
        ribbonA.rotation.y = box.rotation.y;
        ribbonB.rotation.y = box.rotation.y;
        giftGroup.add(ribbonA, ribbonB);
    });

    mainGroup.add(giftGroup);
}

/** 礼物盒在散开时淡出（避免残留在地面） */
export function updateGifts(morph) {
    if (!giftGroup) return;
    const opacity = Math.max(0, 1 - morph * 1.6);
    giftGroup.visible = opacity > 0.02;
    giftGroup.scale.setScalar(1 - morph * 0.35);
}

/* ============================================================
 * 地面光雾
 * ============================================================ */

function createGroundGlow() {
    const theme = currentTheme();

    groundGlow = new THREE.Mesh(
        new THREE.PlaneGeometry(58, 58),
        new THREE.MeshBasicMaterial({
            map: makeGlowTexture(true),
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            opacity: 0.5,
            color: theme.ground,
        })
    );
    groundGlow.rotation.x = -Math.PI / 2;
    groundGlow.position.y = -CONFIG.particles.treeHeight / 2 - 0.2;
    mainGroup.add(groundGlow);

    groundReflection = new THREE.Mesh(
        new THREE.PlaneGeometry(38, 38),
        new THREE.MeshBasicMaterial({
            map: makeGlowTexture(true),
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            opacity: 0.24,
            color: theme.light,
        })
    );
    groundReflection.rotation.x = -Math.PI / 2;
    groundReflection.position.y = -CONFIG.particles.treeHeight / 2 - 0.15;
    mainGroup.add(groundReflection);
}

/** 地面光晕在散开时淡出 */
export function updateGroundGlow(morph) {
    if (groundGlow) groundGlow.material.opacity = 0.5 * Math.max(0, 1 - morph * 1.8);
    if (groundReflection) groundReflection.material.opacity = 0.24 * Math.max(0, 1 - morph * 1.8);
}

/* ============================================================
 * 主题
 * ============================================================ */

export function applyTheme(name) {
    if (!CONFIG.themes[name]) return STATE.theme;
    STATE.theme = name;
    CONFIG.activeTheme = name;

    const theme = CONFIG.themes[name];

    // GPU 粒子颜色
    refreshParticleColors();

    // 星星 / 地面
    if (starGlow) starGlow.material.color.setHex(theme.light);
    if (starHalo) starHalo.material.color.setHex(theme.light);
    if (starOrbit) starOrbit.material.uniforms.uColor.value.setHex(theme.light);
    if (groundGlow) groundGlow.material.color.setHex(theme.ground);
    if (groundReflection) groundReflection.material.color.setHex(theme.light);

    return STATE.theme;
}

export function cycleTheme() {
    const names = Object.keys(CONFIG.themes);
    const i = names.indexOf(STATE.theme);
    return applyTheme(names[(i + 1) % names.length]);
}

/* ============================================================
 * 工具
 * ============================================================ */

function makeGlowTexture(flat = false) {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0, 'rgba(255,255,255,0.98)');
    g.addColorStop(0.18, flat ? 'rgba(255,255,255,0.42)' : 'rgba(255,255,255,0.62)');
    g.addColorStop(0.45, 'rgba(255,255,255,0.14)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
}
