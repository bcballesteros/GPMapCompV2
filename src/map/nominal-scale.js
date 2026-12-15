import { getPointResolution } from 'ol/proj.js';

// Match the interactive OpenLayers ScaleLine's OGC reference pixel.
export const NOMINAL_SCALE_DPI = 25.4 / 0.28;
export const NOMINAL_SCALE_TOLERANCE = 0.000001;

export function getScaleDenominator({ projection, resolution, center }) {
    if (!projection || !center?.every(Number.isFinite) || !Number.isFinite(resolution) || resolution <= 0) {
        return null;
    }
    const groundResolution = getPointResolution(projection, resolution, center, 'm');
    const denominator = groundResolution * (1000 / 25.4) * NOMINAL_SCALE_DPI;
    return Number.isFinite(denominator) && denominator > 0 ? denominator : null;
}

export function getResolutionForScale(denominator, viewState, minResolution, maxResolution) {
    if (!Number.isFinite(denominator) || denominator <= 0) return null;
    let resolution = viewState.resolution;
    // Point resolution can vary with pixel size as well as location (e.g. degrees).
    // Refine within the view's bounds before applying any discrete zoom constraint.
    for (let attempt = 0; attempt < 8; attempt++) {
        const current = getScaleDenominator({ ...viewState, resolution });
        if (current === null) return null;
        const ratio = denominator / current;
        const next = Math.min(maxResolution, Math.max(minResolution, resolution * ratio));
        if (next === resolution || Math.abs(ratio - 1) <= NOMINAL_SCALE_TOLERANCE / 10) break;
        resolution = next;
    }
    return resolution;
}

export function parseScaleDenominator(value) {
    const input = value.trim();
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(input)) return null;
    const denominator = Number(input.replaceAll(',', ''));
    return Number.isFinite(denominator) && denominator > 0 ? denominator : null;
}
