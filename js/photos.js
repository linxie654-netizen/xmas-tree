/**
 * 照片气泡：照片包在透明泡泡里，绕树漂浮、上下浮动，捏合时放大到画面中间。
 *
 * 泡泡 = 一个球体（背面渲染的淡蓝透明）+ 一个高光小面片，都是共享几何体/材质，
 * 所以再多照片也只有几次 draw call。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { mainGroup, clock } from './scene.js';
import { Particle, particleSystem } from './particle.js';
import { createPlaceholderTexture } from './utils.js';

const photoGroup = new THREE.Group();
const textureLoader = new THREE.TextureLoader();
// CORS：外链示例图不带 crossOrigin 会把 WebGL 画布标记为 tainted，Save Image 会失败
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

/** 照片平面的几何体按宽高比在运行时缩放，这里只用一个 1×1 的底 */
const PHOTO_GEO = new THREE.PlaneGeometry(1, 1);

let layoutQueued = false;

export function initPhotos() {
    mainGroup.add(photoGroup);
}

export function photoCount() {
    return photoGroup.children.length;
}

/* ---------------- 加载 ---------------- */

export async function loadInitialPhotos() {
    const local = await readManifest();

    if (local.length) {
        await Promise.all(local.map((name) => loadPhoto(`./images/${name}`, name)));
    } else {
        await Promise.all(
            CONFIG.preload.fallbackImages.map((url) => loadPhoto(url, url.split('/').pop() || ''))
        );
    }

    if (photoCount() === 0) {
        console.info('[tree] 没有加载到照片，已用程序化占位图兜底');
        for (let i = 0; i < CONFIG.photos.placeholderCount; i++) {
            addPhotoToScene(createPlaceholderTexture(i), `placeholder-${i}`);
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
                addPhotoToScene(texture, name);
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

export function addPhotoToScene(texture, name = '') {
    if (photoCount() >= CONFIG.photos.maxCount) {
        texture.dispose();
        return false;
    }

    const bubble = new THREE.Group();

    // 1. 泡泡外壳（放大看照片时隐藏，否则会变成一个巨大的半透明球糊住画面）
    const shell = new THREE.Mesh(BUBBLE_GEO, BUBBLE_MAT);
    bubble.add(shell);

    // 2. 高光（固定在右上角，随气泡一起转，看着像反光）
    const highlight = new THREE.Mesh(HIGHLIGHT_GEO, HIGHLIGHT_MAT);
    highlight.position.set(0.55, 0.55, 0.62);
    highlight.scale.setScalar(1.6);
    bubble.add(highlight);

    // 3. 照片（保持原图比例）
    let aspect = 1;
    if (texture.image && texture.image.height) {
        aspect = texture.image.width / texture.image.height;
    }
    const photoW = aspect >= 1 ? 1.05 : 1.05 * aspect;
    const photoH = aspect >= 1 ? 1.05 / aspect : 1.05;

    const photo = new THREE.Mesh(
        PHOTO_GEO,
        new THREE.MeshBasicMaterial({ map: texture, side: THREE.DoubleSide, toneMapped: false })
    );
    photo.scale.set(photoW, photoH, 1);
    photo.position.z = 0.02;
    bubble.add(photo);

    // 照片背后的柔和衬底，让照片在深色背景上不显得脏
    const backing = new THREE.Mesh(
        PHOTO_GEO,
        new THREE.MeshBasicMaterial({ color: 0x0a1220, transparent: true, opacity: 0.55 })
    );
    backing.scale.set(photoW * 1.06, photoH * 1.06, 1);
    backing.position.z = -0.01;
    bubble.add(backing);

    bubble.scale.setScalar(1);
    bubble.userData.photoName = name;
    bubble.userData.aspect = aspect;
    // 放大时由 particle.js 切换：泡泡壳和高光要藏起来，只留照片 + 细边框
    bubble.userData.shell = shell;
    bubble.userData.highlight = highlight;
    bubble.userData.frame = makeFrame(photoW, photoH);
    bubble.add(bubble.userData.frame);
    bubble.userData.frame.visible = false;

    photoGroup.add(bubble);

    const particle = new Particle(bubble, 'PHOTO');
    particle.bobPhase = Math.random() * Math.PI * 2;
    particle.orbitOffset = Math.random() * Math.PI * 2;
    particleSystem.push(particle);

    queueLayout();
    return true;
}

/** 放大看照片时的细边框（含阴影感），平时隐藏。 */
function makeFrame(w, h) {
    const frame = new THREE.Mesh(
        PHOTO_GEO,
        new THREE.MeshBasicMaterial({ color: 0xffe9a8, transparent: true, opacity: 0.95, toneMapped: false })
    );
    frame.scale.set(w * 1.09, h * 1.09, 1);
    frame.position.z = -0.03;
    return frame;
}

/* ---------------- 排布：绕树螺旋 + 漂浮 ---------------- */
function queueLayout() {
    if (layoutQueued) return;
    layoutQueued = true;
    queueMicrotask(() => {
        layoutQueued = false;
        updatePhotoLayout();
    });
}

export function updatePhotoLayout() {
    const photos = particleSystem.filter((p) => p.type === 'PHOTO');
    if (!photos.length) return;

    const fullH = CONFIG.particles.treeHeight;
    const h = fullH * 0.86;
    const stepY = h / photos.length;

    photos.forEach((p, i) => {
        const y = -h / 2 + stepY * i + stepY / 2;
        const normalizedH = (y + fullH / 2) / fullH;
        const r =
            Math.max(CONFIG.particles.treeRadius * (1.0 - normalizedH), 1.0) + CONFIG.photos.ringRadius * 0.55;
        const angle = normalizedH * Math.PI * 2 * CONFIG.photos.ringTurns + i * GOLDEN_ANGLE;
        p.posTree.set(Math.cos(angle) * r, y, Math.sin(angle) * r);
        p.ringRadius = r;
        p.ringAngle = angle;
        p.ringY = y;
    });
}

/** 气泡的漂浮动画（每帧）：绕树慢慢转 + 上下浮动。 */
export function updatePhotoBubbles(dt, mode) {
    const t = clock.elapsedTime;
    const photos = particleSystem;
    for (let i = 0; i < photos.length; i++) {
        const p = photos[i];
        if (p.type !== 'PHOTO' || !p.posTree) continue;
        if (mode === 'FOCUS' || mode === 'SCATTER' || mode === 'BURST') continue; // 这几种状态下位置由粒子系统接管

        p.ringAngle += CONFIG.photos.orbitSpeed * dt;
        const bob = Math.sin(t * CONFIG.photos.bobSpeed + p.bobPhase) * CONFIG.photos.bobAmplitude;
        p.posTree.set(
            Math.cos(p.ringAngle) * p.ringRadius,
            p.ringY + bob,
            Math.sin(p.ringAngle) * p.ringRadius
        );
    }
}

/* ---------------- 上传 ---------------- */

export function handleImageUpload(event) {
    const files = Array.from(event.target.files || []).filter((f) => f.type.startsWith('image/'));

    // 必须在任何早退之前清空：否则再选同一个文件夹时 change 不会触发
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
        // object URL 比 FileReader 省一份内存
        const url = URL.createObjectURL(file);
        textureLoader.load(
            url,
            (texture) => {
                texture.colorSpace = THREE.SRGBColorSpace;
                texture.anisotropy = 4;
                addPhotoToScene(texture, file.name);
                URL.revokeObjectURL(url);
            },
            undefined,
            () => {
                console.warn(`[tree] 无法读取 ${file.name}`);
                URL.revokeObjectURL(url);
            }
        );
    });
}

/** 取照片列表（按文件名自然排序，供顺序播放用）。 */
export function sortedPhotoParticles() {
    return particleSystem
        .filter((p) => p.type === 'PHOTO')
        .sort((a, b) =>
            String(a.mesh.userData.photoName || '').localeCompare(
                String(b.mesh.userData.photoName || ''),
                undefined,
                { numeric: true }
            )
        );
}
