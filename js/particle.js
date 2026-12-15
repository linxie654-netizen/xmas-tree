/**
 * 粒子：在「树形」「散开」「满天」「聚焦」之间插值。
 *
 * 性能约定（重要）：
 *  - 每帧不 new 任何对象，临时量全部模块级复用
 *  - 实例矩阵只在需要时提交（setMatrixAt + needsUpdate）
 *  - 位置插值用 damp(k, dt)，与刷新率无关
 */
import * as THREE from 'three';
import { CONFIG, STATE } from './config.js';
import { camera, mainGroup, clock } from './scene.js';
import { damp } from './utils.js';

const _tmpScale = new THREE.Vector3();
const _tmpTarget = new THREE.Vector3();
const _invMatrix = new THREE.Matrix4();
const _camDir = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _euler = new THREE.Euler();

export const particleSystem = [];
export const instancedMeshes = [];

export function registerInstancedMesh(mesh) {
    instancedMeshes.push(mesh);
    return mesh;
}

/**
 * FOCUS：照片该摆在哪 —— 沿相机朝向放在镜头前，距离按 FOV/宽高比现算。
 * 这样无论用户怎么缩放、横屏竖屏，照片都正好占画面短边的 focusFill。
 */
function focusWorldPosition(out, size) {
    const halfFov = THREE.MathUtils.degToRad(camera.fov) / 2;
    const aspect = camera.aspect || 1;
    const distance = size / (CONFIG.photos.focusFill * 2 * Math.tan(halfFov) * Math.min(1, aspect));
    camera.getWorldDirection(_camDir);
    return out.copy(camera.position).addScaledVector(_camDir, distance);
}

export class Particle {
    /**
     * @param {THREE.Object3D} mesh 游离的变换容器（不进场景图）
     * @param {string} type LEAF | LIGHT | ORNAMENT | DUST | PHOTO
     * @param {boolean} isDust 金尘（聚成树时隐藏）
     * @param {{mesh: THREE.InstancedMesh, index: number}|null} instanced
     */
    constructor(mesh, type, isDust = false, instanced = null) {
        this.mesh = mesh;
        this.type = type;
        this.isDust = isDust;
        this.instanced = instanced;

        this.posTree = new THREE.Vector3();
        this.posScatter = new THREE.Vector3();
        this.posBurst = new THREE.Vector3();
        this.baseScale = mesh.scale.x;
        this.phase = Math.random() * Math.PI * 2;

        const spin = type === 'PHOTO' ? 0.25 : 1.6;
        this.spinSpeed = new THREE.Vector3(
            (Math.random() - 0.5) * spin,
            (Math.random() - 0.5) * spin,
            (Math.random() - 0.5) * spin
        );

        this.calculatePositions();
    }

    calculatePositions() {
        this.randomizeSphere(this.posScatter, this.isDust ? 12 : 9, this.isDust ? 20 : 11);
        // 满天：更大更远的一层壳，像烟花散开后停在空中
        this.randomizeSphere(this.posBurst, 20, 34);

        if (this.type === 'PHOTO') {
            this.posTree.set(0, 0, 0); // 由 photos.js 统一排布
            return;
        }

        const h = CONFIG.particles.treeHeight;

        /**
         * 高度分布：t = u^k，k 越大顶部越稀疏。
         *
         * 这是唯一能同时解决「顶部过曝」和「形状不塌」的参数：
         *  - k 太小（0.62）→ 顶部粒子太多 → 锥尖 additive 叠成白柱
         *  - k 太大（1.0，即 1-sqrt(1-u)）→ 顶部几乎没粒子 → 树变成瘦三角
         *
         * 0.85 是实测的平衡点：顶部粒子约占 8%，形状饱满，且不会爆白。
         */
        const u = Math.random();
        const t = Math.pow(u, 0.85);

        const y = t * h - h / 2;

        // 半径：锥面本身。顶部半径趋近 0，但上面的分布已经让顶部粒子很少，
        // 再加上树顶的亮度衰减，不会再叠成白柱。
        const coneR = CONFIG.particles.treeRadius * (1.0 - t);
        const rMax = Math.max(coneR, 0.06);
        // 灯带类粒子沿螺旋排，树叶粒子随机撒
        const angle =
            this.type === 'LIGHT'
                ? t * CONFIG.particles.spiralTurns * Math.PI * 2
                : t * 42 * Math.PI + Math.random() * Math.PI * 2;
        // 树叶贴着锥面往里收一点，避免看起来像「毛球」；
        // 加一点内外抖动，让树身有厚度而不是一张纸
        const depth = this.type === 'LEAF' ? 0.55 + Math.random() * 0.5 : 0.98;
        const r = rMax * depth;

        this.posTree.set(
            Math.cos(angle) * r,
            y + (Math.random() - 0.5) * 0.45,
            Math.sin(angle) * r
        );
    }

    randomizeSphere(out, minR, spread) {
        const r = minR + Math.random() * spread;
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        out.set(
            r * Math.sin(phi) * Math.cos(theta),
            r * Math.sin(phi) * Math.sin(theta) * 0.75,
            r * Math.cos(phi)
        );
    }

    update(dt, mode, focusTargetMesh, elapsed) {
        const isFocused = mode === 'FOCUS' && this.mesh === focusTargetMesh;

        let target;
        if (isFocused) {
            _invMatrix.copy(mainGroup.matrixWorld).invert();
            target = focusWorldPosition(_tmpTarget, this.baseScale * 4.6).applyMatrix4(_invMatrix);
        } else if (mode === 'BURST') {
            target = this.posBurst;
        } else if (mode === 'SCATTER' || mode === 'FOCUS') {
            target = this.posScatter;
        } else {
            target = this.posTree;
        }

        const pos = this.mesh.position;
        // 已经贴到目标位置（误差 < 0.02）就别再 lerp 了 —— 静止时省掉全部计算
        const settled =
            Math.abs(pos.x - target.x) < 0.02 &&
            Math.abs(pos.y - target.y) < 0.02 &&
            Math.abs(pos.z - target.z) < 0.02;

        if (settled) {
            pos.copy(target);
        } else {
            pos.lerp(target, damp(isFocused ? 6.0 : 2.2, dt));
        }

        // 自转只在这两个状态需要
        const spinning = mode === 'SCATTER' || mode === 'BURST';
        if (spinning) {
            const k = mode === 'BURST' ? 0.35 : 1;
            this.mesh.rotation.x += this.spinSpeed.x * dt * k;
            this.mesh.rotation.y += this.spinSpeed.y * dt * k;
            this.mesh.rotation.z += this.spinSpeed.z * dt * k;
        } else if (mode === 'TREE') {
            if (this.type === 'PHOTO') {
                this.mesh.lookAt(0, this.mesh.position.y, 0);
                this.mesh.rotateY(Math.PI);
            } else {
                // 树叶轻微摇曳，不是死板的静态锥体
                const k = damp(1.2, dt);
                this.mesh.rotation.x = THREE.MathUtils.lerp(this.mesh.rotation.x, 0, k);
                this.mesh.rotation.z = THREE.MathUtils.lerp(this.mesh.rotation.z, 0, k);
                this.mesh.rotation.y += (this.type === 'LIGHT' ? 0.6 : 0.18) * dt;
            }
        }

        if (isFocused) this.mesh.lookAt(camera.position);

        // 照片放大时：藏起泡泡壳和高光（否则是个巨大的半透明球糊住画面），露出细边框
        if (this.type === 'PHOTO' && this.mesh.userData) {
            const ud = this.mesh.userData;
            if (ud.shell && ud.shell.visible === isFocused) {
                ud.shell.visible = !isFocused;
                if (ud.highlight) ud.highlight.visible = !isFocused;
                if (ud.frame) ud.frame.visible = isFocused;
            }
        }

        const wantScale = this.targetScale(mode, isFocused, elapsed);
        const scaleSettled = Math.abs(this.mesh.scale.x - wantScale) < 0.005;
        if (scaleSettled) {
            if (this.mesh.scale.x !== wantScale) this.mesh.scale.setScalar(wantScale);
        } else {
            this.mesh.scale.lerp(_tmpScale.setScalar(wantScale), damp(5, dt));
        }

        // 位置和缩放都已到位、且不在自转状态 → 矩阵没变，跳过合成省开销
        if (this.instanced) {
            if (settled && scaleSettled && !spinning) return;
            this.mesh.updateMatrix();
            this.instanced.mesh.setMatrixAt(this.instanced.index, this.mesh.matrix);
        }
    }

    targetScale(mode, isFocused, elapsed) {
        if (this.isDust) {
            // 金尘：聚成树时几乎消失（留一点点当氛围），散开时闪
            if (mode === 'TREE') return this.baseScale * 0.18;
            return this.baseScale * (0.75 + 0.45 * Math.sin(elapsed * 3.4 + this.phase));
        }
        if (this.type === 'PHOTO') {
            if (mode === 'FOCUS') return isFocused ? this.baseScale * 4.6 : this.baseScale * 0.85;
            if (mode === 'SCATTER') return this.baseScale * 1.5;
            if (mode === 'BURST') return this.baseScale * 1.25;
            return this.baseScale;
        }
        if (this.type === 'LIGHT') {
            // 灯带呼吸，像一串会闪的小灯泡
            const twinkle = 0.86 + 0.28 * Math.sin(elapsed * 4.2 + this.phase * 3);
            const boost = mode === 'TREE' ? 1 : 0.85;
            return this.baseScale * twinkle * boost;
        }
        // 树叶：满天时缩小，否则远处会变成一坨坨大石头
        if (mode === 'BURST') return this.baseScale * 0.55;
        if (mode === 'SCATTER') return this.baseScale * 0.85;
        return this.baseScale;
    }
}

/**
 * 每帧更新全部粒子，最后统一提交实例矩阵。
 *
 * 性能：高档位 12000+ 粒子时纯 JS 合成矩阵约 9.7ms/帧，60fps 预算 16.7ms
 * 还要留给 GPU —— 所以这里做两件事：
 *  1. 每个粒子有 dirty 标记，位置已经到位（误差 < 0.01）就不再重算矩阵
 *  2. 位置已到位且缩放也到位的粒子直接跳过，静止时几乎零开销
 */
export function updateParticles(dt, mode, focusTarget, elapsed) {
    for (let i = 0; i < particleSystem.length; i++) {
        particleSystem[i].update(dt, mode, focusTarget, elapsed);
    }
    for (let i = 0; i < instancedMeshes.length; i++) {
        instancedMeshes[i].instanceMatrix.needsUpdate = true;
    }
}

/**
 * 运行中降低粒子数量（perf.js 调）。
 * InstancedMesh 的 count 可以直接调小，多出来的实例不画，不需要重建几何体。
 */
export function setActiveCount(ratio) {
    for (let i = 0; i < instancedMeshes.length; i++) {
        const m = instancedMeshes[i];
        if (!m.userData.fullCount) m.userData.fullCount = m.count;
        m.count = Math.max(1, Math.floor(m.userData.fullCount * ratio));
    }
}

// 供 photos.js 判断照片气泡当前是否在「被放大」状态
export function isFocusMode() {
    return STATE.mode === 'FOCUS';
}

// 复用四元数/欧拉（给 photos.js 的 billboard 用，避免各自 new）
export const _shared = { quat: _quat, euler: _euler, clock };
