/**
 * 圣诞树：三层粒子 + 挂球 + 星星 + 礼物盒 + 地面光晕。
 *
 * 层次（自内向外）：
 *  1. LEAF     树身主色粒子（默认绿，可换白/红/金/蓝/粉），密实成型
 *  2. LIGHT    螺旋灯带，绕树一圈圈往上
 *  3. ORNAMENT 彩色挂球，大小不一
 *  4. DUST     微尘（散开时才明显）
 * 全部走 InstancedMesh，draw call 与粒子数无关。
 *
 * 树色切换只重刷 instanceColor，不重建几何体 —— 瞬时完成。
 */
import * as THREE from 'three';
import { CONFIG, STATE, currentTheme } from './config.js';
import { mainGroup, camera, clock, scene } from './scene.js';
import { Particle, particleSystem, registerInstancedMesh } from './particle.js';

let star = null;
let starGlow = null;
let groundGlow = null;
let groundReflection = null;
let giftGroup = null;

/** 各层的 InstancedMesh 引用，换色时要重刷它们的 instanceColor */
let foliageMesh = null;
let lightMesh = null;
let ornamentMesh = null;

export function createTree() {
    createFoliage();
    createLights();
    createOrnaments();
    createStar();
    createGifts();
    createGroundGlow();
}

/* ---------------- 1. 树叶粒子（树身主色） ---------------- */

function createFoliage() {
    const count = CONFIG.particles.foliage;
    if (!count) return;

    /**
     * 关键：用 MeshBasicMaterial + AdditiveBlending 而不是 Standard。
     *
     * 参考视频里那些是「发光的星尘颗粒」，不是被灯照亮的实心树叶：
     *  - Standard 材质转到背光面就黑掉 —— 这就是「旋转的时候没有颜色」的原因
     *  - Basic 不受灯光影响，转到哪都亮，再用 instanceColor 上色即可
     *  - additive 让密集处自然叠亮，颗粒感更强
     */
    const geometry = new THREE.IcosahedronGeometry(CONFIG.particles.leafSize, 0);
    const material = new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: 0.52,          // 单个粒子当一个亮点，密度本身负责亮度
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
    });

    const instanced = makeInstancedMesh(geometry, material, count, true);
    foliageMesh = instanced;

    for (let i = 0; i < count; i++) {
        const holder = new THREE.Object3D();
        holder.scale.setScalar(0.55 + Math.random() * 0.9);
        holder.rotation.set(Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28);
        particleSystem.push(new Particle(holder, 'LEAF', false, { mesh: instanced, index: i }));
    }

    paintFoliage();
}

/**
 * 给树叶上色（初始化 & 换主题都走这里）。
 *
 * 颜色规则：
 *  - 高度越高越亮（受光）
 *  - 约 16% 的颗粒用碎彩点缀，避免整棵树一个色
 *  - 顶部（t > 0.82）改用主题深色并压暗：additive 下锥尖叠十几个粒子
 *    就会逼近白色，必须靠颜色抵消
 */
function paintFoliage() {
    if (!foliageMesh) return;

    const theme = currentTheme();
    const dark = new THREE.Color(theme.leafDark);
    const mid = new THREE.Color(theme.leafMid);
    const light = new THREE.Color(theme.leafLight);
    const confetti = theme.confetti.map((c) => new THREE.Color(c));
    const topColor = new THREE.Color(theme.leafDark).multiplyScalar(0.55);
    const color = new THREE.Color();

    const h = CONFIG.particles.treeHeight;
    const leaves = particleSystem.filter((p) => p.type === 'LEAF');

    for (let i = 0; i < leaves.length; i++) {
        const p = leaves[i];
        const t = (p.posTree.y + h / 2) / h;
        const mix = Math.min(1, Math.max(0, t * 0.85 + Math.random() * 0.3));

        if (mix < 0.45) color.copy(dark).lerp(mid, mix / 0.45);
        else color.copy(mid).lerp(light, (mix - 0.45) / 0.55);

        /**
         * 亮度补偿。
         *
         * 人眼对绿色的亮度感知远高于红/蓝，additive 叠加后同样是 0.5 的强度，
         * 绿色看起来正常，红色却偏暗。所以按主题给一个增益，
         * 让六种颜色在屏幕上的「明度」尽量一致。
         */
        color.multiplyScalar((0.95 + Math.random() * 0.35) * (theme.gain || 1));

        if (t > 0.82) {
            const k = (t - 0.82) / 0.18;
            color.lerp(topColor, Math.min(1, k * 1.35));
            color.multiplyScalar(1 - k * 0.55);
        }

        // 碎彩点缀：红色主题下白色会显得发粉，所以比例降一点
        const confettiChance = STATE.theme === 'red' ? 0.1 : 0.16;
        if (Math.random() < confettiChance) {
            color.copy(confetti[(Math.random() * confetti.length) | 0]);
            color.multiplyScalar(0.55);
            if (t > 0.82) color.multiplyScalar(0.5);
        }

        foliageMesh.setColorAt(i, color);
    }

    if (foliageMesh.instanceColor) foliageMesh.instanceColor.needsUpdate = true;
}

/** 挂球换色。 */
function paintOrnaments() {
    if (!ornamentMesh) return;
    const theme = currentTheme();
    const palette = theme.ornaments.map((c) => new THREE.Color(c));
    const ornaments = particleSystem.filter((p) => p.type === 'ORNAMENT');
    for (let i = 0; i < ornaments.length; i++) {
        ornamentMesh.setColorAt(i, palette[i % palette.length]);
    }
    if (ornamentMesh.instanceColor) ornamentMesh.instanceColor.needsUpdate = true;
}

/**
 * 切换树色主题（UI / 按键调用）。
 * 只重刷颜色，不重建几何体，所以是瞬时的。
 */
export function applyTheme(name) {
    if (!CONFIG.themes[name]) return STATE.theme;
    STATE.theme = name;
    CONFIG.activeTheme = name;

    const theme = CONFIG.themes[name];

    paintFoliage();
    paintOrnaments();

    // 灯带颜色
    if (lightMesh && lightMesh.material) {
        lightMesh.material.color.setHex(theme.light);
    }

    // 地面光晕 / 倒影
    if (groundGlow && groundGlow.material) {
        groundGlow.material.color.setHex(theme.ground);
    }
    if (groundReflection && groundReflection.material) {
        groundReflection.material.color.setHex(theme.light);
    }

    // 星星光晕跟着主色调走
    if (starGlow && starGlow.material) {
        starGlow.material.color.setHex(theme.light);
    }

    return STATE.theme;
}

/** 循环切到下一个主题，返回新主题名。 */
export function cycleTheme() {
    const names = Object.keys(CONFIG.themes);
    const i = names.indexOf(STATE.theme);
    return applyTheme(names[(i + 1) % names.length]);
}

/* ---------------- 2. 金色螺旋灯带 ---------------- */

function createLights() {
    const count = CONFIG.particles.lights;
    if (!count) return;

    const geometry = new THREE.SphereGeometry(CONFIG.particles.lightSize, 10, 8);
    const material = new THREE.MeshBasicMaterial({
        color: currentTheme().light,   // 偏金的暖黄，别用纯白（纯白会被 Bloom 冲成一片）
        transparent: true,
        opacity: 0.95,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
    });

    const instanced = makeInstancedMesh(geometry, material, count, false);
    lightMesh = instanced;

    for (let i = 0; i < count; i++) {
        const holder = new THREE.Object3D();
        holder.scale.setScalar(0.6 + Math.random() * 0.9);
        const p = new Particle(holder, 'LIGHT', false, { mesh: instanced, index: i });
        // 灯带严格贴螺旋。只铺到树高 88% —— 再往上半径趋近 0，
        // 几十个发光小球会挤成一根白色光柱（树顶过曝的主因之一）。
        const h = CONFIG.particles.treeHeight;
        const t = (i / Math.max(1, count - 1)) * 0.88;
        const y = t * h - h / 2;
        const rMax = Math.max(CONFIG.particles.treeRadius * (1.0 - t), 0.15);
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

    const geometry = new THREE.SphereGeometry(0.5, 16, 12);
    // 同样用 Basic：挂球转到背光面不能变黑，否则转一圈颜色就没了
    const material = new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: 0.95,
        toneMapped: false,
    });

    const instanced = makeInstancedMesh(geometry, material, count, false);
    ornamentMesh = instanced;
    const palette = currentTheme().ornaments.map((c) => new THREE.Color(c));

    for (let i = 0; i < count; i++) {
        const holder = new THREE.Object3D();
        // 挂球比树叶大一点，但别太抢（视频里挂球是点缀，不是主角）
        const s = 0.18 + Math.random() * 0.22;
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
        color: currentTheme().light,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        opacity: 0.42,          // 压低：0.85 会把树顶糊成一团白
    });
    starGlow = new THREE.Sprite(glowMat);
    starGlow.scale.setScalar(4.2);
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
    star.material.emissiveIntensity = 1.1 * pulse;
    if (starGlow) starGlow.scale.setScalar(4.2 * (1 + 0.08 * Math.sin(clock.elapsedTime * 1.7)));
}

/* ---------------- 5. 礼物盒 + 地面光晕 ---------------- */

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
            // Basic + 略微压暗，靠边缘的丝带提亮，避免整块死色
            new THREE.MeshBasicMaterial({
                color: new THREE.Color(palette[i % palette.length]).multiplyScalar(0.78),
                toneMapped: false,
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
    const theme = currentTheme();
    // 地面光晕：一个躺平的径向渐变面片，additive 叠加，让树像站在发光地面上
    const texture = makeGlowTexture(true);
    const geometry = new THREE.PlaneGeometry(46, 46);
    const material = new THREE.MeshBasicMaterial({
        map: texture,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        opacity: 0.5,
        color: theme.ground,
    });
    groundGlow = new THREE.Mesh(geometry, material);
    groundGlow.rotation.x = -Math.PI / 2;
    groundGlow.position.y = -CONFIG.particles.treeHeight / 2 - 0.2;
    mainGroup.add(groundGlow);

    // 地面倒影：把树的颜色淡淡反在地面
    const reflTex = makeGlowTexture(true);
    groundReflection = new THREE.Mesh(
        new THREE.PlaneGeometry(30, 30),
        new THREE.MeshBasicMaterial({
            map: reflTex,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            opacity: 0.22,
            color: theme.light,
        })
    );
    groundReflection.rotation.x = -Math.PI / 2;
    groundReflection.position.y = -CONFIG.particles.treeHeight / 2 - 0.15;
    mainGroup.add(groundReflection);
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
