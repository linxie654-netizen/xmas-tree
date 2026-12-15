/**
 * 照片气泡：照片包在透明泡泡里，绕树漂浮、上下浮动，捏合时放大到画面中间。
 *
 * 独立管理（不再依赖旧的 CPU 粒子系统），因为树身粒子已经全部搬到 GPU，
 * 照片数量很少（几十张），用普通的 Mesh + 逐帧更新完全够用。
 */
import * as THREE from 'three';
import { CONFIG, STATE } from './config.js';
import { mainGroup, camera, clock } from './scene.js';
import { createPlaceholderTexture } from './utils.js';

const photoGroup = new THREE.Group();
const textureLoader = new THREE.TextureLoader();
textureLoader.setCrossOrigin('anonymous');

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/* 共享几何体 / 材质 */
const BUBBLE_GEO = new THREE.SphereGeometry(1, 20, 16);
const BUBBLE_MAT = new THREE.MeshPhysicalMaterial({
    color: 0xbfe6ff,
    metalness: 0,
    roughness: 0.05,
    transparent: true,
    opacity: 0.13,
    transmission: 0.85,
    thickness: 0.6,
    side: THREE.BackSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
});

const HIGHLIGHT_GEO = new THREE.SphereGeometry(0.22, 10, 8);
const HIGHLIGHT_MAT = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.5,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
});

const PHOTO_GEO = new THREE.PlaneGeometry(1, 1);

/** 所有照片气泡（每项带自己的排布参数） */
const bubbles = [];

let layoutQueued = false;

export function initPhotos() {
    mainGroup.add(photoGroup);
}

export function photoCount() {
    return bubbles.length;
}

/** 给 UI 用的照片列表（按文件名自然排序）。 */
export function sortedPhotoParticles() {
    return bubbles
        .slice()
        .sort((a, b) =>
            String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true })
        );
}

/** 兼容旧接口：返回 [{ mesh, name, url }] */
export function photoList() {
    return sortedPhotoParticles().map((b) => ({ mesh: b.group, name: b.name, url: b.url }));
}

/* ---------------- 加载 ---------------- */

export async function loadInitialPhotos() {
    const local = await readManifest();

    if (local.length) {
        await Promise.all(local.map((name) => loadPhoto(`./images/${name}`, name)));
    } else if (CONFIG.preload.fallbackImages.length) {
        await Promise.all(
            CONFIG.preload.fallbackImages.map((url) => loadPhoto(url, url.split('/').pop() || ''))
        );
    }

    /**
     * 一张照片都没有：用程序化占位图撑住树上的气泡。
     * 注意 url 传空字符串 —— 这样全屏播放会跳过它们，
     * 不会出现「播别人的照片」或「播占位图」的尴尬。
     */
    if (photoCount() === 0) {
        console.info('[tree] 还没有照片 · 树上显示占位气泡，点「照片」上传你自己的');
        for (let i = 0; i < CONFIG.photos.placeholderCount; i++) {
            addPhotoToScene(createPlaceholderTexture(i), '', '');
        }
    }
}

async function readManifest() {
    try {
        const res = await fetch(CONFIG.preload.manifest, { cache: 'no-cache' });
        if (!res.ok) return [];
        const list = await res.json();
        return Array.isArray(list) ? list.filter((n) => typeof n === 'string') : [];
    } catch {
        return [];
    }
}

function loadPhoto(url, name = '') {
    return new Promise((resolve) => {
        textureLoader.load(
            url,
            (texture) => {
                texture.colorSpace = THREE.SRGBColorSpace;
                texture.anisotropy = 4;
                addPhotoToScene(texture, name, url);
                resolve(true);
            },
            undefined,
            () => {
                console.warn(`[tree] 照片加载失败：${url}`);
                resolve(false);
            }
        );
    });
}

/* ---------------- 造一个气泡 ---------------- */

export function addPhotoToScene(texture, name = '', url = '') {
    if (bubbles.length >= CONFIG.photos.maxCount) {
        texture.dispose();
        return false;
    }

    const group = new THREE.Group();

    // 1. 泡泡外壳（放大看照片时隐藏）
    const shell = new THREE.Mesh(BUBBLE_GEO, BUBBLE_MAT);
    group.add(shell);

    // 2. 高光
    const highlight = new THREE.Mesh(HIGHLIGHT_GEO, HIGHLIGHT_MAT);
    highlight.position.set(0.55, 0.55, 0.62);
    highlight.scale.setScalar(1.6);
    group.add(highlight);

    // 3. 照片（保持原图比例）
    let aspect = 1;
    if (texture.image && texture.image.height) {
        aspect = texture.image.width / texture.image.height;
    }
    const photoW = aspect >= 1 ? 1.05 : 1.05 * aspect;
    const photoH = aspect >= 1 ? 1.05 / aspect : 1.05;

    const photoMat = new THREE.MeshBasicMaterial({
        map: texture, side: THREE.DoubleSide, toneMapped: false,
    });
    const photo = new THREE.Mesh(PHOTO_GEO, photoMat);
    photo.scale.set(photoW, photoH, 1);
    photo.position.z = 0.02;
    group.add(photo);

    // 4. 衬底
    const backing = new THREE.Mesh(
        PHOTO_GEO,
        new THREE.MeshBasicMaterial({ color: 0x0a1220, transparent: true, opacity: 0.55 })
    );
    backing.scale.set(photoW * 1.06, photoH * 1.06, 1);
    backing.position.z = -0.01;
    group.add(backing);

    // 5. 放大时的金框
    const frame = new THREE.Mesh(
        PHOTO_GEO,
        new THREE.MeshBasicMaterial({ color: 0xffe9a8, transparent: true, opacity: 0.95, toneMapped: false })
    );
    frame.scale.set(photoW * 1.09, photoH * 1.09, 1);
    frame.position.z = -0.03;
    frame.visible = false;
    group.add(frame);

    group.scale.setScalar(1);
    group.userData.photoName = name;
    group.userData.photoUrl = url;
    group.userData.aspect = aspect;

    photoGroup.add(group);

    const bubble = {
        group,
        shell,
        highlight,
        frame,
        photoMat,
        name,
        url,
        aspect,
        ringRadius: 1,
        ringAngle: 0,
        ringY: 0,
        bobPhase: Math.random() * Math.PI * 2,
        scale: 1,
        pinchSpeed: 0,
        spinAngle: 0,
    };
    bubbles.push(bubble);

    queueLayout();
    return true;
}

/* ---------------- 排布 ---------------- */

function queueLayout() {
    if (layoutQueued) return;
    layoutQueued = true;
    queueMicrotask(() => {
        layoutQueued = false;
        updatePhotoLayout();
    });
}

export function updatePhotoLayout() {
    const n = bubbles.length;
    if (!n) return;

    const fullH = CONFIG.particles.treeHeight;
    const h = fullH * 0.86;
    const stepY = h / n;

    bubbles.forEach((b, i) => {
        const y = -h / 2 + stepY * i + stepY / 2;
        const normalizedH = (y + fullH / 2) / fullH;
        const r =
            Math.max(CONFIG.particles.treeRadius * (1.0 - normalizedH), 1.0) + CONFIG.photos.ringRadius * 0.55;
        const angle = normalizedH * Math.PI * 2 * CONFIG.photos.ringTurns + i * GOLDEN_ANGLE;

        b.ringRadius = r;
        b.ringAngle = angle;
        b.ringY = y;

        b.group.position.set(Math.cos(angle) * r, y, Math.sin(angle) * r);
    });
}

/**
 * 每帧更新气泡：绕树漂浮 + 放大/缩回 + 捏合速度驱动的动态效果。
 *
 * 捏合速度（target.userData.pinchSpeed）决定：
 *  - 放大倍率上限（捏得越快，能推到越大）
 *  - 自转速度
 *  - 颜色变化速度
 *  - 周围粒子的爆发强度
 */
export function updatePhotoBubbles(dt, mode) {
    if (!bubbles.length) return;

    const t = clock.elapsedTime;
    const focusTarget = STATE.focusTarget;

    for (let i = 0; i < bubbles.length; i++) {
        const b = bubbles[i];
        const isFocused = mode === 'FOCUS' && b.group === focusTarget;

        // ---- 捏合速度：平滑衰减，松手后自然回落 ----
        const rawSpeed = b.group.userData.pinchSpeed || 0;
        b.pinchSpeed = (b.pinchSpeed || 0) * Math.exp(-2.6 * dt) + rawSpeed * (1 - Math.exp(-8 * dt));
        // 归一化到 0..1（rate 实际范围约 0..1.5）
        const sp = Math.min(1, b.pinchSpeed / 1.2);

        // ---- 目标缩放：捏得越快推得越大 ----
        let want = 1;
        if (isFocused) {
            // 基础 4.2，最快可到 6.5（有上限，不会飞出屏幕）
            want = 4.2 + sp * 2.3;
        } else if (mode === 'SCATTER') {
            want = 1.4;
        } else if (mode === 'BURST') {
            want = 1.2;
        }

        b.scale += (want - b.scale) * (1 - Math.exp(-6 * dt));
        // 硬上限，防止极端手势把照片推出屏幕
        b.scale = Math.min(b.scale, 6.8);
        b.group.scale.setScalar(b.scale);

        // ---- 放大时藏泡泡壳、露金框 ----
        if (b.shell.visible === isFocused) {
            b.shell.visible = !isFocused;
            b.highlight.visible = !isFocused;
            b.frame.visible = isFocused;
        }

        // ---- 位置 ----
        if (isFocused) {
            /**
             * 放到相机前方居中。
             * 距离随缩放自适应：照片越大，相机越远，避免占满屏幕。
             */
            const dist = 15 + b.scale * 1.5;
            const target = new THREE.Vector3();
            camera.getWorldDirection(target);
            target.multiplyScalar(dist).add(camera.position);
            b.group.position.copy(mainGroup.worldToLocal(target.clone()));

            // 自转：捏得越快转得越快
            b.spinAngle = (b.spinAngle || 0) + sp * 3.4 * dt;
            // 绕 Z 轴轻微摆动（照片自身旋转）
            b.group.rotation.z = Math.sin(b.spinAngle) * 0.14 * (0.3 + sp);

            b.group.lookAt(camera.position);
            // lookAt 会覆盖 rotation，所以旋转要在 lookAt 之后叠加
            b.group.rotateZ(Math.sin(b.spinAngle) * 0.12 * (0.3 + sp));

            // 颜色变化：捏得越快，色相偏移越明显
            if (b.photoMat) {
                const hueShift = Math.sin(t * (1 + sp * 5)) * sp * 0.5;
                b.photoMat.color.setHSL(
                    (0.5 + hueShift * 0.35 + 1) % 1,
                    sp * 0.55,
                    0.5 + sp * 0.12
                );
            }

            // 金框随速度变亮
            if (b.frame && b.frame.material) {
                b.frame.material.color.setHSL(0.12, 0.85, 0.6 + sp * 0.3);
            }
        } else if (mode === 'TREE' || mode === 'FOCUS') {
            b.ringAngle += CONFIG.photos.orbitSpeed * dt;
            const bob = Math.sin(t * CONFIG.photos.bobSpeed + b.bobPhase) * CONFIG.photos.bobAmplitude;
            b.group.position.set(
                Math.cos(b.ringAngle) * b.ringRadius,
                b.ringY + bob,
                Math.sin(b.ringAngle) * b.ringRadius
            );
            b.group.lookAt(camera.position);

            // 非放大状态：恢复原色
            if (b.photoMat) b.photoMat.color.setRGB(1, 1, 1);
            b.group.rotation.z = 0;
        }
    }
}

/* ---------------- 上传 ---------------- */

export function handleImageUpload(event) {
    const files = Array.from(event.target.files || []).filter((f) => f.type.startsWith('image/'));

    // 必须在任何早退之前清空，否则再选同一批文件 change 不会触发
    event.target.value = '';

    if (!files.length) return;

    const room = CONFIG.photos.maxCount - photoCount();
    if (room <= 0) {
        console.warn(`[tree] 已达 ${CONFIG.photos.maxCount} 张上限`);
        return;
    }
    if (files.length > room) {
        console.warn(`[tree] 选中 ${files.length} 张，只加载前 ${room} 张`);
    }

    files.slice(0, room).forEach((file) => {
        const url = URL.createObjectURL(file);
        textureLoader.load(
            url,
            (texture) => {
                texture.colorSpace = THREE.SRGBColorSpace;
                texture.anisotropy = 4;
                // 全屏播放需要能重新拿到这张图，所以保留 blob URL（不 revoke）
                addPhotoToScene(texture, file.name, url);
            },
            undefined,
            () => {
                console.warn(`[tree] 无法读取 ${file.name}`);
                URL.revokeObjectURL(url);
            }
        );
    });
}
