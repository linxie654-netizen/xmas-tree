/**
 * 圣诞树：三层粒子 + 挂球 + 星星 + 礼物盒 + 地面光晕。
 *
 * 层次（自内向外）：
 *  1. LEAF     深→亮绿的树叶粒子，密实成型，勾出圆锥轮廓
 *  2. LIGHT    金色螺旋灯带，绕树一圈圈往上
 *  3. ORNAMENT 红/金/蓝/粉/银 挂球，大小不一，带高光
 *  4. DUST     金色微尘（散开时才明显）
 * 全部走 InstancedMesh，draw call 与粒子数无关。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { mainGroup, camera, clock, scene } from './scene.js';
import { Particle, particleSystem, registerInstancedMesh } from './particle.js';

let star = null;
let starGlow = null;
let groundGlow = null;
let giftGroup = null;

export function createTree() {
    createFoliage();
    createLights();
    createOrnaments();
    createStar();
    createGifts();
    createGroundGlow();
}

/* ---------------- 1. 树叶粒子（绿色为主） ---------------- */

function createFoliage() {
    const count = CONFIG.particles.foliage;
    if (!count) return;

    // 用低面数球体，配合实例缩放做出「针叶团」的感觉，比立方体柔和
    const geometry = new THREE.IcosahedronGeometry(CONFIG.particles.leafSize, 0);
    const material = new THREE.MeshStandardMaterial({
        // 不要开 vertexColors：那是读 geometry 的顶点色。
        // InstancedMesh 的逐实例颜色由 instanceColor 自动启用（USE_INSTANCING_COLOR）。
        metalness: 0.0,
        roughness: 0.75,
        emissive: new THREE.Color(0x0d3a18),
        emissiveIntensity: 0.85,
        flatShading: true,
    });

    const instanced = makeInstancedMesh(geometry, material, count, true);

    const dark = new THREE.Color(CONFIG.colors.leafDark);
    const mid = new THREE.Color(CONFIG.colors.leafMid);
    const light = new THREE.Color(CONFIG.colors.leafLight);
    const color = new THREE.Color();

    for (let i = 0; i < count; i++) {
        const holder = new THREE.Object3D();
        holder.scale.setScalar(0.7 + Math.random() * 0.8);
        holder.rotation.set(Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28);
        const p = new Particle(holder, 'LEAF', false, { mesh: instanced, index: i });
        particleSystem.push(p);

        // 越高越亮（受顶部星光照射），再掺一点随机，避免整片死绿
        const h = CONFIG.particles.treeHeight;
        const t = (p.posTree.y + h / 2) / h;
        const mix = Math.min(1, Math.max(0, t * 0.85 + Math.random() * 0.28));
        if (mix < 0.45) color.copy(dark).lerp(mid, mix / 0.45);
        else color.copy(mid).lerp(light, (mix - 0.45) / 0.55);
        instanced.setColorAt(i, color);
    }
    if (instanced.instanceColor) instanced.instanceColor.needsUpdate = true;
}

/* ---------------- 2. 金色螺旋灯带 ---------------- */

function createLights() {
    const count = CONFIG.particles.lights;
    if (!count) return;

    const geometry = new THREE.SphereGeometry(CONFIG.particles.lightSize, 10, 8);
    const material = new THREE.MeshBasicMaterial({
        color: 0xffc93c,   // 偏金的暖黄，别用纯白（纯白会被 Bloom 冲成一片）
        transparent: true,
        opacity: 0.95,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
    });

    const instanced = makeInstancedMesh(geometry, material, count, false);

    for (let i = 0; i < count; i++) {
        const holder = new THREE.Object3D();
        holder.scale.setScalar(0.6 + Math.random() * 0.9);
        const p = new Particle(holder, 'LIGHT', false, { mesh: instanced, index: i });
        // 灯带必须严格贴螺旋，覆盖掉 Particle 里随机的角度
        const h = CONFIG.particles.treeHeight;
        const t = i / Math.max(1, count - 1);
        const y = t * h - h / 2;
        const rMax = Math.max(CONFIG.particles.treeRadius * (1.0 - t), 0.35);
        const angle = t * CONFIG.particles.spiralTurns * Math.PI * 2;
        const r = rMax * 1.02; // 稍微贴在树叶外侧
        p.posTree.set(Math.cos(angle) * r, y, Math.sin(angle) * r);
        holder.position.copy(p.posTree);
        particleSystem.push(p);
    }
}

/* ---------------- 3. 彩色挂球 ---------------- */

function createOrnaments() {
    const count = CONFIG.particles.ornaments;
    if (!count) return;

    const geometry = new THREE.SphereGeometry(0.5, 20, 16);
    const material = new THREE.MeshStandardMaterial({
        metalness: 0.25,
        roughness: 0.25,
        envMapIntensity: 1.1,
        emissiveIntensity: 0.5,
    });

    const instanced = makeInstancedMesh(geometry, material, count, false);
    const palette = CONFIG.colors.ornaments.map((c) => new THREE.Color(c));

    for (let i = 0; i < count; i++) {
        const holder = new THREE.Object3D();
        // 大小不一：0.35–0.85
        const s = 0.35 + Math.random() * 0.5;
        holder.scale.setScalar(s);
        const p = new Particle(holder, 'ORNAMENT', false, { mesh: instanced, index: i });
        // 挂球挂在树身表面（半径略大于树叶），高度随机分布
        const h = CONFIG.particles.treeHeight;
        const t = Math.pow(Math.random(), 0.7);
        const y = t * h - h / 2 + 0.3;
        const rMax = Math.max(CONFIG.particles.treeRadius * (1.0 - t), 0.4);
        const angle = Math.random() * Math.PI * 2;
        const r = rMax * (0.92 + Math.random() * 0.12);
        p.posTree.set(Math.cos(angle) * r, y, Math.sin(angle) * r);
        holder.position.copy(p.posTree);
        particleSystem.push(p);
        // 挂球颜色：明确给每个实例一个高饱和色，不要靠材质底色
        const c = palette[i % palette.length];
        instanced.setColorAt(i, c);
    }
    if (instanced.instanceColor) instanced.instanceColor.needsUpdate = true;
}

/* ---------------- 4. 顶端星星 ---------------- */

function createStar() {
    const shape = new THREE.Shape();
    const points = 5;
    const outer = 1.55;
    const inner = 0.68;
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
        depth: 0.36,
        bevelEnabled: true,
        bevelThickness: 0.1,
        bevelSize: 0.1,
        bevelSegments: 2,
    });
    geometry.center();

    const material = new THREE.MeshStandardMaterial({
        color: 0xffe9a8,
        emissive: 0xffc23a,
        emissiveIntensity: 1.6,
        metalness: 1.0,
        roughness: 0.05,
    });

    star = new THREE.Mesh(geometry, material);
    star.position.set(0, CONFIG.particles.treeHeight / 2 + 1.5, 0);
    mainGroup.add(star);

    // 星星光晕：一张 additive 的径向渐变贴图，比 Bloom 更可控
    const glowTexture = makeGlowTexture();
    const glowMat = new THREE.SpriteMaterial({
        map: glowTexture,
        color: 0xffd97a,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        opacity: 0.85,
    });
    starGlow = new THREE.Sprite(glowMat);
    starGlow.scale.setScalar(9);
    starGlow.position.copy(star.position);
    mainGroup.add(starGlow);
}

/** 星星：billboard 正对镜头 + 自转 + 呼吸。 */
export function updateStar(dt = 0.016) {
    if (!star) return;
    star.lookAt(camera.position);
    // 沿自身 Z 轴慢慢转（视觉上就是星星在缓缓旋转）
    star.rotateZ(dt * 0.55);
    const pulse = 1 + 0.12 * Math.sin(clock.elapsedTime * 2.1);
    star.material.emissiveIntensity = 1.6 * pulse;
    if (starGlow) starGlow.scale.setScalar(9 * (1 + 0.08 * Math.sin(clock.elapsedTime * 1.7)));
}

/* ---------------- 5. 礼物盒 + 地面光晕 ---------------- */

function createGifts() {
    giftGroup = new THREE.Group();
    const palette = [0xff2d3a, 0x2f8bff, 0xffd166, 0x2f9b47, 0xff7ab8];
    const ribbon = new THREE.MeshStandardMaterial({ color: 0xfff3c4, metalness: 0.6, roughness: 0.25 });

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
            new THREE.MeshStandardMaterial({
                color: palette[i % palette.length],
                metalness: 0.35,
                roughness: 0.42,
                emissive: new THREE.Color(palette[i % palette.length]).multiplyScalar(0.12),
            })
        );
        box.position.set(spot.x, -CONFIG.particles.treeHeight / 2 + size * 0.41, spot.z);
        box.rotation.y = spot.r;
        giftGroup.add(box);

        // 丝带：两条薄片交叉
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

function createGroundGlow() {
    // 地面光晕：一个躺平的径向渐变面片，additive 叠加，让树像站在发光地面上
    const texture = makeGlowTexture(true);
    const geometry = new THREE.PlaneGeometry(46, 46);
    const material = new THREE.MeshBasicMaterial({
        map: texture,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        opacity: 0.5,
        color: 0x6fd08a,
    });
    groundGlow = new THREE.Mesh(geometry, material);
    groundGlow.rotation.x = -Math.PI / 2;
    groundGlow.position.y = -CONFIG.particles.treeHeight / 2 - 0.2;
    mainGroup.add(groundGlow);

    // 地面倒影：把树的颜色淡淡反在地面（用一个大一点的椭圆 + 低透明度）
    const reflTex = makeGlowTexture(true);
    const refl = new THREE.Mesh(
        new THREE.PlaneGeometry(30, 30),
        new THREE.MeshBasicMaterial({
            map: reflTex,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            opacity: 0.22,
            color: 0xffd166,
        })
    );
    refl.rotation.x = -Math.PI / 2;
    refl.position.y = -CONFIG.particles.treeHeight / 2 - 0.15;
    mainGroup.add(refl);
}

/* ---------------- 6. 金色微尘 ---------------- */

export function createDust() {
    const count = CONFIG.particles.dust;
    if (!count) return;

    const geometry = new THREE.TetrahedronGeometry(0.075, 0);
    const material = new THREE.MeshBasicMaterial({
        color: 0xffe9b0,
        transparent: true,
        opacity: 0.85,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
    });
    const instanced = makeInstancedMesh(geometry, material, count, false);

    for (let i = 0; i < count; i++) {
        const holder = new THREE.Object3D();
        holder.scale.setScalar(0.5 + Math.random());
        particleSystem.push(new Particle(holder, 'DUST', true, { mesh: instanced, index: i }));
    }
}

/* ---------------- 工具 ---------------- */

function makeInstancedMesh(geometry, material, count, withColor) {
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.userData.fullCount = count;
    if (withColor) {
        // 让 three 自己建 instanceColor（它会挂到 USE_INSTANCING_COLOR 上）；
        // 手动塞 InstancedBufferAttribute 的话着色器拿不到，整棵树会变黑。
        const white = new THREE.Color(0xffffff);
        for (let i = 0; i < count; i++) mesh.setColorAt(i, white);
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    mainGroup.add(mesh);
    return registerInstancedMesh(mesh);
}

/** 径向渐变贴图（光晕 / 地面光）。flat=true 时更扁一些。 */
function makeGlowTexture(flat = false) {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0, 'rgba(255,255,255,0.95)');
    g.addColorStop(0.25, flat ? 'rgba(255,255,255,0.35)' : 'rgba(255,255,255,0.55)');
    g.addColorStop(0.6, 'rgba(255,255,255,0.10)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
}
