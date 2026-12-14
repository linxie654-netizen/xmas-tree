/**
 * 飘雪 + 背景星光。
 * 挂在 scene（不是 mainGroup）上，所以树旋转时雪不跟着转。
 * 雪的位置数组在创建时一次性分配，运行中只改数值，不产生垃圾。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { scene, clock } from './scene.js';
import { createSnowflakeTexture, makeStarTexture } from './utils.js';

const AREA = { x: 110, y: 70, z: 70 };
const RESET_BELOW = -34;
const RESET_TO = 32;

let snowSystem = null;
let starField = null;
let fallSpeeds = null;
let swayAmounts = null;
let swayPhase = null;
let baseCount = 0;

export function createSnow() {
    baseCount = CONFIG.particles.snow;
    if (!baseCount) return;

    const positions = new Float32Array(baseCount * 3);
    fallSpeeds = new Float32Array(baseCount);
    swayAmounts = new Float32Array(baseCount);
    swayPhase = new Float32Array(baseCount);

    for (let i = 0; i < baseCount; i++) {
        positions[i * 3] = THREE.MathUtils.randFloatSpread(AREA.x);
        positions[i * 3 + 1] = THREE.MathUtils.randFloatSpread(AREA.y);
        positions[i * 3 + 2] = THREE.MathUtils.randFloatSpread(AREA.z);

        fallSpeeds[i] = 5 + Math.random() * 10;
        swayAmounts[i] = 0.15 + Math.random() * 0.55;
        swayPhase[i] = Math.random() * Math.PI * 2;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    const material = new THREE.PointsMaterial({
        color: 0xffffff,
        size: 0.42,
        map: createSnowflakeTexture(),
        transparent: true,
        opacity: 0.75,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        sizeAttenuation: true,
    });

    snowSystem = new THREE.Points(geometry, material);
    snowSystem.frustumCulled = false;
    scene.add(snowSystem);

    createStarField();
}

/** 远处的背景星光：静态点云，不参与逐帧更新，几乎不耗性能。 */
function createStarField() {
    const count = 900;
    const positions = new Float32Array(count * 3);
    const radius = 160;
    for (let i = 0; i < count; i++) {
        // 球壳取点，压扁一点更像星空
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        const r = radius * (0.7 + Math.random() * 0.3);
        positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
        positions[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta) * 0.6;
        positions[i * 3 + 2] = r * Math.cos(phi);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    const material = new THREE.PointsMaterial({
        color: 0xdfe9ff,
        size: 1.6,
        map: makeStarTexture(),
        transparent: true,
        opacity: 0.55,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        sizeAttenuation: true,
    });

    starField = new THREE.Points(geometry, material);
    starField.frustumCulled = false;
    scene.add(starField);
}

export function updateSnow(dt) {
    if (!snowSystem) return;

    const positions = snowSystem.geometry.attributes.position.array;
    const t = clock.elapsedTime;
    const active = snowSystem.geometry.drawRange.count === Infinity
        ? baseCount
        : Math.min(baseCount, snowSystem.geometry.drawRange.count);

    for (let i = 0; i < active; i++) {
        positions[i * 3 + 1] -= fallSpeeds[i] * dt;
        positions[i * 3] += Math.sin(t * 1.7 + swayPhase[i]) * swayAmounts[i] * dt;

        if (positions[i * 3 + 1] < RESET_BELOW) {
            positions[i * 3] = THREE.MathUtils.randFloatSpread(AREA.x);
            positions[i * 3 + 1] = RESET_TO;
            positions[i * 3 + 2] = THREE.MathUtils.randFloatSpread(AREA.z);
        }
    }

    snowSystem.geometry.attributes.position.needsUpdate = true;

    // 背景星光缓慢自转，增加氛围（只动一个对象的旋转，几乎零成本）
    if (starField) starField.rotation.y = t * 0.01;
}

/** 降档时减少可见雪花（不重建几何体）。 */
export function updateSnowCount(ratio) {
    if (!snowSystem) return;
    const count = Math.max(1, Math.floor(baseCount * ratio));
    snowSystem.geometry.setDrawRange(0, count);
}
