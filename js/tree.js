/**
 * 圣诞树主体：GPU 星尘 + 金色螺旋 + 挂球 + 顶部星星 + 礼物盒 + 地面光雾。
 *
 * 树身、灯带、微尘全部由 particles-gpu.js 的着色器驱动（4 万粒子无压力）。
 * 这里只负责：
 *  - 挂球（数量少，用 InstancedMesh）
 *  - 星星（带光晕、光环、定期闪光）
 *  - 礼物盒、地面光雾
 *  - 主题切换时同步颜色
 */
import * as THREE from 'three';
import { CONFIG, STATE, currentTheme } from './config.js';
import { mainGroup, camera, clock } from './scene.js';
import { initParticleSystem, refreshParticleColors, particleGroup } from './particles-gpu.js';

let star = null;
let starGlow = null;
let starHalo = null;
let starSparkle = null;
let groundGlow = null;
let groundReflection = null;
let giftGroup = null;
let ornamentMesh = null;
let ornamentParticles = null;

export function createTree() {
    // GPU 星尘（树身 + 螺旋 + 微尘）
    initParticleSystem(mainGroup);

    createOrnaments();
    createStar();
    createGifts();
    createGroundGlow();
}

/* ---------------- 挂球 ---------------- */

function createOrnaments() {
    const count = CONFIG.particles.ornaments;
    if (!count) return;

    const geometry = new THREE.SphereGeometry(0.5, 16, 12);
    const material = new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: 0.95,
        toneMapped: false,
    });

    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.userData.fullCount = count;
    mainGroup.add(mesh);
    ornamentMesh = mesh;

    const theme = currentTheme();
    const palette = theme.ornaments.map((c) => new THREE.Color(c));
    const dummy = new THREE.Object3D();

    const h = CONFIG.particles.treeHeight;
    const R = CONFIG.particles.treeRadius;

    ornamentParticles = [];

    for (let i = 0; i < count; i++) {
        const t = Math.pow(Math.random(), 0.7);
        const y = t * h - h / 2 + 0.3;
        const rMax = Math.max(R * (1.0 - t), 0.4);
        const angle = Math.random() * Math.PI * 2;
        const r = rMax * (0.9 + Math.random() * 0.14);

        const s = 0.16 + Math.random() * 0.2;
        dummy.position.set(Math.cos(angle) * r, y, Math.sin(angle) * r);
        dummy.scale.setScalar(s);
        dummy.rotation.set(0, 0, 0);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
        mesh.setColorAt(i, palette[i % palette.length]);

        ornamentParticles.push({
            pos: dummy.position.clone(),
            scale: s,
            phase: Math.random() * Math.PI * 2,
        });
    }

    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
}

/* ---------------- 顶部星星 ---------------- */

function createStar() {
    const shape = new THREE.Shape();
    const points = 5;
    const outer = 1.7;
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
        depth: 0.4,
        bevelEnabled: true,
        bevelThickness: 0.12,
        bevelSize: 0.12,
        bevelSegments: 2,
    });
    geometry.center();

    const material = new THREE.MeshBasicMaterial({
        color: 0xfff8dc,   // 近乎纯白偏暖，Bloom 会把它推成金色光核
        toneMapped: false,
    });

    star = new THREE.Mesh(geometry, material);
    star.position.set(0, CONFIG.particles.treeHeight / 2 + 1.8, 0);
    // 整体放大：星星必须是全场最亮的视觉焦点
    star.scale.setScalar(1.35);
    mainGroup.add(star);

    const theme = currentTheme();

    // 光晕（sprite）
    const glowMat = new THREE.SpriteMaterial({
        map: makeGlowTexture(),
        color: theme.light,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        opacity: 0.95,
    });
    starGlow = new THREE.Sprite(glowMat);
    starGlow.scale.setScalar(16);
    starGlow.position.copy(star.position);
    mainGroup.add(starGlow);

    // 外圈光环（更淡更大）
    const haloMat = new THREE.SpriteMaterial({
        map: makeGlowTexture(),
        color: theme.light,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        opacity: 0.42,
    });
    starHalo = new THREE.Sprite(haloMat);
    starHalo.scale.setScalar(34);
    starHalo.position.copy(star.position);
    mainGroup.add(starHalo);

    // 定期闪光：一个小 sprite 快速放大淡出
    const sparkMat = new THREE.SpriteMaterial({
        map: makeGlowTexture(),
        color: 0xffffff,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        opacity: 0,
    });
    starSparkle = new THREE.Sprite(sparkMat);
    starSparkle.scale.setScalar(1);
    starSparkle.position.copy(star.position);
    mainGroup.add(starSparkle);
}

let sparkleTimer = 0;

export function updateStar(dt = 0.016) {
    if (!star) return;

    const t = clock.elapsedTime;

    // billboard + 自转
    star.lookAt(camera.position);
    star.rotateZ(t * 0.35);

    // 呼吸式亮度
    const breathe = 1.35 * (1 + 0.14 * Math.sin(t * 1.8));
    star.scale.setScalar(breathe);

    if (starGlow) {
        starGlow.scale.setScalar(16 * (1 + 0.12 * Math.sin(t * 1.5)));
        starGlow.material.opacity = 0.8 + 0.15 * Math.sin(t * 1.5);
    }
    if (starHalo) {
        starHalo.scale.setScalar(34 * (1 + 0.16 * Math.sin(t * 0.9 + 1)));
        starHalo.material.opacity = 0.32 + 0.14 * Math.sin(t * 0.9 + 1);
    }

    // 定期闪光
    sparkleTimer -= dt;
    if (sparkleTimer <= 0 && starSparkle) {
        sparkleTimer = 2.2 + Math.random() * 3.5;
        starSparkle.userData.age = 0;
        starSparkle.userData.active = true;
    }
    if (starSparkle && starSparkle.userData.active) {
        starSparkle.userData.age += dt;
        const k = starSparkle.userData.age / 0.7;
        if (k >= 1) {
            starSparkle.userData.active = false;
            starSparkle.material.opacity = 0;
        } else {
            starSparkle.scale.setScalar(4 + k * 26);
            starSparkle.material.opacity = (1 - k) * 0.85;
        }
    }
}

/* ---------------- 礼物盒 ---------------- */

function createGifts() {
    giftGroup = new THREE.Group();
    const palette = [0xff2d3a, 0x2f8bff, 0xffd166, 0x2f9b47, 0xff7ab8];
    const ribbon = new THREE.MeshBasicMaterial({ color: 0xfff3c4, toneMapped: false });

    const spots = [
        { x: -5.4, z: 3.2, s: 1.35, r: 0.4 },
        { x: 4.8, z: 4.0, s: 1.15, r: -0.5 },
        { x: -2.2, z: 6.2, s: 1.0, r: 0.9 },
        { x: 6.4, z: 0.6, s: 0.9, r: 0.2 },
        { x: 0.8, z: 7.0, s: 0.8, r: -0.9 },
    ];

    spots.forEach((spot, i) => {
        const size = spot.s;
        const box = new THREE.Mesh(
            new THREE.BoxGeometry(size, size * 0.82, size),
            new THREE.MeshBasicMaterial({
                color: new THREE.Color(palette[i % palette.length]).multiplyScalar(0.78),
                toneMapped: false,
            })
        );
        box.position.set(spot.x, -CONFIG.particles.treeHeight / 2 + size * 0.41, spot.z);
        box.rotation.y = spot.r;
        giftGroup.add(box);

        const ribbonA = new THREE.Mesh(new THREE.BoxGeometry(size * 0.16, size * 0.84, size * 1.02), ribbon);
        const ribbonB = new THREE.Mesh(new THREE.BoxGeometry(size * 1.02, size * 0.84, size * 0.16), ribbon);
        ribbonA.position.copy(box.position);
        ribbonB.position.copy(box.position);
        ribbonA.rotation.y = box.rotation.y;
        ribbonB.rotation.y = box.rotation.y;
        giftGroup.add(ribbonA, ribbonB);
    });

    mainGroup.add(giftGroup);
}

/* ---------------- 地面光雾 ---------------- */

function createGroundGlow() {
    const theme = currentTheme();

    groundGlow = new THREE.Mesh(
        new THREE.PlaneGeometry(52, 52),
        new THREE.MeshBasicMaterial({
            map: makeGlowTexture(true),
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            opacity: 0.42,
            color: theme.ground,
        })
    );
    groundGlow.rotation.x = -Math.PI / 2;
    groundGlow.position.y = -CONFIG.particles.treeHeight / 2 - 0.2;
    mainGroup.add(groundGlow);

    groundReflection = new THREE.Mesh(
        new THREE.PlaneGeometry(34, 34),
        new THREE.MeshBasicMaterial({
            map: makeGlowTexture(true),
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            opacity: 0.2,
            color: theme.light,
        })
    );
    groundReflection.rotation.x = -Math.PI / 2;
    groundReflection.position.y = -CONFIG.particles.treeHeight / 2 - 0.15;
    mainGroup.add(groundReflection);
}

/* ---------------- 每帧：挂球轻微浮动 ---------------- */

export function updateTree(dt) {
    if (!ornamentMesh || !ornamentParticles) return;
    const t = clock.elapsedTime;
    const dummy = new THREE.Object3D();

    for (let i = 0; i < ornamentParticles.length; i++) {
        const o = ornamentParticles[i];
        const bob = Math.sin(t * 1.4 + o.phase) * 0.08;
        dummy.position.set(o.pos.x, o.pos.y + bob, o.pos.z);
        dummy.scale.setScalar(o.scale);
        dummy.updateMatrix();
        ornamentMesh.setMatrixAt(i, dummy.matrix);
    }
    ornamentMesh.instanceMatrix.needsUpdate = true;
}

/* ---------------- 主题 ---------------- */

export function applyTheme(name) {
    if (!CONFIG.themes[name]) return STATE.theme;
    STATE.theme = name;
    CONFIG.activeTheme = name;

    const theme = CONFIG.themes[name];

    // GPU 粒子颜色
    refreshParticleColors();

    // 挂球
    if (ornamentMesh) {
        const palette = theme.ornaments.map((c) => new THREE.Color(c));
        for (let i = 0; i < palette.length; i++) {
            // 只更新能被 palette 覆盖到的实例
        }
        const count = ornamentMesh.userData.fullCount || 0;
        for (let i = 0; i < count; i++) {
            ornamentMesh.setColorAt(i, palette[i % palette.length]);
        }
        if (ornamentMesh.instanceColor) ornamentMesh.instanceColor.needsUpdate = true;
    }

    // 星星 / 地面
    if (starGlow) starGlow.material.color.setHex(theme.light);
    if (starHalo) starHalo.material.color.setHex(theme.light);
    if (groundGlow) groundGlow.material.color.setHex(theme.ground);
    if (groundReflection) groundReflection.material.color.setHex(theme.light);

    return STATE.theme;
}

export function cycleTheme() {
    const names = Object.keys(CONFIG.themes);
    const i = names.indexOf(STATE.theme);
    return applyTheme(names[(i + 1) % names.length]);
}

/* ---------------- 工具 ---------------- */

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
