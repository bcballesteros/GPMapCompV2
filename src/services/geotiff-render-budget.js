// Estimate the color/depth buffers and the OpenLayers post-process target.
// Consecutive layers may share a drawing buffer. Charging each layer is conservative.
export const rasterSurfaceBytesPerPixel = 12;

export class RasterBudgetError extends Error {
    constructor() {
        super('This view exceeds the combined GeoTIFF rendering budget. Hide a raster layer or use a smaller viewport.');
        this.name = 'RasterBudgetError';
    }
}

const liveFrames = new Map();
let outputFrame;
let canvasBytes = 0;
let reprojectionBytes = 0;

function releaseReprojectionScratch() {
    reprojectionBytes = 0;
    for (const canvas of canvasGLPool.splice(0)) {
        canvas.getContext('webgl')?.getExtension('WEBGL_lose_context')?.loseContext();
    }
}

export function recordGeoTiffReprojection(bytes, policy, cancelled) {
    // OL 10.8 returns this scratch canvas to its pool before publishing the
    // CPU tile. Resetting it releases temporary textures left to WebGL GC.
    reprojectionBytes += bytes;
    if (cancelled || reprojectionBytes >= policy.reprojectionBatchBytes) releaseReprojectionScratch();
}

function total(frames, field) {
    let bytes = 0;
    for (const frame of frames.values()) bytes += frame[field];
    return bytes;
}

function fitsOutput(frames, policy, extraCanvasBytes = 0) {
    const liveProjected = Math.max(total(liveFrames, 'retainedBytes'), policy.liveProjectedReserve);
    return total(frames, 'retainedBytes') + liveProjected <= policy.projectedBytes &&
        total(frames, 'surfaceBytes') + total(liveFrames, 'surfaceBytes') + canvasBytes + extraCanvasBytes <= policy.surfaceBytes;
}

export function beginGeoTiffOutputFrame(policy) {
    const controller = new AbortController();
    const scope = { controller, policy, signal: controller.signal, frames: new Map(), close() {
        if (outputFrame === scope) outputFrame = undefined;
        scope.frames.clear();
        releaseReprojectionScratch();
    } };
    outputFrame = scope;
    return scope;
}

export function releaseGeoTiffFrame(layer, scope) {
    if (scope) scope.frames.delete(layer);
    else if (liveFrames.delete(layer) && !liveFrames.size) releaseReprojectionScratch();
}

export function planGeoTiffFrames(layers, plans, policy, scope) {
    const frames = scope?.frames ?? liveFrames;
    for (const layer of layers) frames.delete(layer);
    for (const [layer, plan] of plans) frames.set(layer, plan);
    const fits = () => scope ?
        !scope.signal.aborted && fitsOutput(frames, policy) : total(frames, 'retainedBytes') <= policy.projectedBytes;
    if (!fits()) {
        // Reduce fallback residency before refusing a complete current frame.
        for (const plan of plans.values()) plan.retainedBytes = plan.frameBytes;
        if (!fits()) {
            for (const layer of layers) frames.delete(layer);
            if (scope && !scope.signal.aborted) scope.controller.abort(new RasterBudgetError());
            return false;
        }
    }
    if (!scope && outputFrame && !fitsOutput(outputFrame.frames, outputFrame.policy)) {
        // Navigation takes priority. The detached attempt owns its cancellation
        // and disposes its renderer before any later output starts.
        outputFrame.controller.abort(new RasterBudgetError());
    }
    if (!scope && !liveFrames.size) releaseReprojectionScratch();
    return true;
}

export function reserveGeoTiffCanvases(bytes, policy) {
    if (!fitsOutput(outputFrame?.frames ?? new Map(), policy, bytes)) throw new RasterBudgetError();
    canvasBytes += bytes;
    let remaining = bytes;
    return (bytesToRelease = remaining) => {
        canvasBytes -= bytesToRelease;
        remaining -= bytesToRelease;
    };
}
import { canvasGLPool } from 'ol/reproj/glreproj.js';

