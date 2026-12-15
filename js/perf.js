/**
 * 性能守护：采样真实帧率，掉帧就自动降档（粒子数、像素比、Bloom），只降不升。
 *
 * 目的很直接：普通电脑流畅、手机上别发烫卡死，用户不用手动调。
 * 注意粒子已经全在 GPU，所以这里降的是 drawRange（少画一些）和像素比。
 */
import { CONFIG, downgradeQuality } from './config.js';
import { applyPixelRatio, setBloomEnabled } from './scene.js';
import { setParticleRatio } from './particles-gpu.js';

const state = {
    frames: 0,
    elapsed: 0,
    downgrades: 0,
    warmup: 2.5,       // 前 2.5 秒不判定（首帧编译着色器、下载资源都会拖低帧率）
    ratio: 1,
    lastReport: '',
};

export function initPerf() {
    state.frames = 0;
    state.elapsed = 0;
}

/** 每帧调用（dt 秒）。 */
export function tickPerf(dt, onDowngrade) {
    // 页面失焦时降低负载：不采样，也不降档（避免误判）
    if (document.hidden) {
        state.frames = 0;
        state.elapsed = 0;
        return;
    }

    state.elapsed += dt;
    state.frames++;

    if (state.elapsed < CONFIG.perf.sampleMs / 1000) return;

    const fps = state.frames / state.elapsed;
    state.frames = 0;
    state.elapsed = 0;

    if (state.warmup > 0) {
        state.warmup -= CONFIG.perf.sampleMs / 1000;
        return;
    }

    if (fps >= CONFIG.perf.downgradeBelow) return;
    if (state.downgrades >= CONFIG.perf.maxDowngrades) return;

    state.downgrades++;

    // 1) 先少画 30% 粒子（最省）
    state.ratio *= 0.7;
    setParticleRatio(state.ratio);

    // 2) 第二次降档同时降画质档位（像素比 + Bloom）
    if (state.downgrades >= 2) {
        const next = downgradeQuality();
        if (next) {
            applyPixelRatio();
            if (CONFIG.render.bloom === false) setBloomEnabled(false);
        }
    }

    // 3) 第三次直接关 Bloom，保帧率
    if (state.downgrades >= 3) setBloomEnabled(false);

    const msg = `帧率 ${fps.toFixed(0)}fps，已自动降档（粒子 ${(state.ratio * 100).toFixed(0)}%）`;
    console.info('[tree]', msg);
    state.lastReport = msg;
    if (onDowngrade) onDowngrade(msg);
}

export function perfInfo() {
    return { ...state };
}
