import { getTransform } from 'ol/proj.js';
import { apply } from 'ol/transform.js';
import proj4 from 'proj4';

const MAX_DISTANCE_METERS = 1_000_000;
const MIN_DISTANCE_METERS = 0.01;
const MAX_LABEL_ERROR = 0.01;
const MAX_SEGMENT_VARIATION = 0.02;
const numberFormat = new Intl.NumberFormat('en', { useGrouping: false, maximumFractionDigits: 2 });

export class OutputScaleBarError extends Error {
    constructor() {
        super('A reliable scale bar is unavailable for this map view. Zoom in, adjust the view, or clear Include Scale Bar.');
        this.name = 'OutputScaleBarError';
    }
}

function longitudeDifference(from, to) {
    return ((to - from + 180) % 360 + 360) % 360 - 180;
}

function distanceFrom([lon, lat]) {
    // A WGS 84 azimuthal equidistant projection gives the geodesic distance
    // from its origin as the radial distance. Proj4 uses Vincenty's inverse.
    const radial = proj4('EPSG:4326', `+proj=aeqd +lat_0=${lat} +lon_0=0 +ellps=WGS84 +units=m`);
    return ([endLon, endLat]) => {
        const delta = longitudeDifference(lon, endLon);
        if (Math.abs(delta) > 45) return NaN;
        return Math.hypot(...radial.forward([delta, endLat]));
    };
}

function groundCoordinates(frame, width, height) {
    const { transform, projection, size } = frame;
    const [frameWidth, frameHeight] = size;
    const extent = projection.getExtent();
    const wraps = projection.canWrapX();
    const [a, , c] = transform;
    // A single antimeridian crossing is fine. Multiple copies of the world
    // would make short-path distances ambiguous as a scale for the artwork.
    if (wraps && Math.abs(a * frameWidth) + Math.abs(c * frameHeight) >
        (extent[2] - extent[0]) * (1 + 1e-12)) throw new OutputScaleBarError();

    const toLonLat = getTransform(projection, 'EPSG:4326');
    if (!toLonLat) throw new OutputScaleBarError();
    return (x, y) => {
        const coordinate = apply(transform, [x * frameWidth / width, y * frameHeight / height]);
        const [east, north] = coordinate;
        if (extent && (north < extent[1] || north > extent[3] ||
            (!wraps && (east < extent[0] || east > extent[2])))) return null;

        try {
            const [lon, lat] = toLonLat(coordinate, undefined, 2);
            // Stay outside Proj4's near-pole azimuthal shortcut and reject
            // invalid inverse projections before attempting a measurement.
            if (Number.isFinite(lon) && Math.abs(lat) <= 89.999) return [lon, lat];
        } catch {
            return null;
        }
        return null;
    };
}

function closestPixelLength(distanceAt, meters, min, max) {
    let lower = min;
    while (lower < max) {
        const mid = Math.floor((lower + max) / 2);
        if (distanceAt(mid) < meters) lower = mid + 1;
        else max = mid;
    }
    if (lower > min && Math.abs(distanceAt(lower - 1) - meters) < Math.abs(distanceAt(lower) - meters)) return lower - 1;
    return lower;
}

function hasConsistentScale(coordinateAt, length, distance) {
    const expected = distance / 4;
    let start = coordinateAt(0);
    for (let step = 1; step <= 4; step++) {
        const end = coordinateAt(length * step / 4);
        if (!end || !(Math.abs(distanceFrom(start)(end) - expected) <= expected * MAX_SEGMENT_VARIATION)) return false;
        start = end;
    }
    return true;
}

export function calculateOutputScaleBar(frame, width, height, allowLonger = false) {
    const margin = Math.max(16, Math.round(width * 0.0125));
    const fontSize = Math.max(25, Math.min(36, Math.round(Math.max(width, height) * 0.014)));
    const padding = Math.ceil(fontSize * 0.32);
    const barHeight = 2 * Math.max(5, Math.round(fontSize * 0.14));
    const x = margin + padding;
    const y = height - margin - padding - barHeight / 2;
    const min = 60;
    // The wider range is only used as a fallback when the default calibrated
    // segment cannot fit centered labels. Its geographic scale is measured.
    let max = allowLonger ? Math.min(480, Math.floor(width * 0.2)) : Math.min(360, Math.floor(width * 0.16));
    if (!frame || y < margin + padding + fontSize + barHeight || max < min) throw new OutputScaleBarError();

    const coordinate = groundCoordinates(frame, width, height);
    const coordinateAt = length => coordinate(x + length, y);
    const start = coordinateAt(0);
    if (!start) throw new OutputScaleBarError();
    const measure = distanceFrom(start);
    const distanceAt = length => {
        const end = coordinateAt(length);
        return end ? measure(end) : NaN;
    };
    while (max >= min && !Number.isFinite(distanceAt(max))) max = Math.floor(max / 2);
    if (max < min) throw new OutputScaleBarError();

    const maxMeters = Math.min(MAX_DISTANCE_METERS, distanceAt(max));
    const minMeters = Math.max(MIN_DISTANCE_METERS, distanceAt(min) / (1 + MAX_LABEL_ERROR));
    for (let power = 10 ** Math.floor(Math.log10(maxMeters)); power >= MIN_DISTANCE_METERS && power * 5 >= minMeters; power /= 10) {
        for (const step of [5, 2, 1]) {
            const meters = Number((step * power).toPrecision(1));
            if (meters > maxMeters || meters < minMeters) continue;
            const nominalMidpointMeters = meters / 2;
            const preferredLength = closestPixelLength(distanceAt, meters, min, max);
            let length, measured, midpointMeters;
            for (let offset = 0; offset <= max - min && length === undefined; offset++) {
                for (const candidate of offset === 0
                    ? [preferredLength]
                    : [preferredLength + offset, preferredLength - offset]) {
                    if (candidate < min || candidate > max) continue;
                    const candidateMeters = distanceAt(candidate);
                    if (!(Math.abs(candidateMeters - meters) <= meters * MAX_LABEL_ERROR) ||
                        !hasConsistentScale(coordinateAt, candidate, candidateMeters)) continue;
                    const candidateMidpoint = distanceAt(Math.round(candidate / 2));
                    if (!Number.isFinite(candidateMidpoint) ||
                        Math.abs(candidateMidpoint - nominalMidpointMeters) > nominalMidpointMeters * MAX_LABEL_ERROR) continue;
                    length = candidate;
                    measured = candidateMeters;
                    midpointMeters = candidateMidpoint;
                    break;
                }
            }
            if (length === undefined) continue;
            const label = meters >= 1000 ? `${numberFormat.format(meters / 1000)} km` : `${numberFormat.format(meters)} m`;
            const midpointLabel = numberFormat.format(nominalMidpointMeters / (meters >= 1000 ? 1000 : 1));
            return { x, y, length, meters, midpointMeters, label, midpointLabel, fontSize, padding, barHeight };
        }
    }
    throw new OutputScaleBarError();
}

export function drawOutputScaleBar(context, frame, width, height) {
    let scale = calculateOutputScaleBar(frame, width, height);
    context.save();
    try {
        let labelFontSize, startWidth, midpointWidth, endWidth, split, minimumGap;
        const measureLabels = () => {
            const { length, midpointLabel, label, fontSize } = scale;
            labelFontSize = fontSize;
            split = Math.round(length / 2);
            do {
                context.font = `600 ${labelFontSize}px Arial, sans-serif`;
                startWidth = Math.ceil(context.measureText('0').width);
                midpointWidth = Math.ceil(context.measureText(midpointLabel).width);
                endWidth = Math.ceil(context.measureText(label).width);
                minimumGap = Math.max(6, Math.round(labelFontSize * 0.28));
                if (startWidth / 2 + minimumGap <= split - midpointWidth / 2 &&
                    endWidth / 2 + minimumGap <= length - split - midpointWidth / 2) return true;
                labelFontSize -= 2;
            } while (labelFontSize >= 12);
            return false;
        };
        if (!measureLabels()) {
            scale = calculateOutputScaleBar(frame, width, height, true);
            if (!measureLabels()) throw new OutputScaleBarError();
        }
        const { x, y, length, midpointLabel, label, fontSize, padding, barHeight } = scale;
        context.font = `600 ${labelFontSize}px Arial, sans-serif`;
        const contentLeft = Math.min(-startWidth / 2, split - midpointWidth / 2, length - endWidth / 2);
        const contentRight = Math.max(length + endWidth / 2, split + midpointWidth / 2, startWidth / 2);
        const contentWidth = Math.ceil(contentRight - contentLeft);
        const top = y - barHeight / 2;
        const badgeTop = top - labelFontSize - padding - 4;
        const badgeHeight = top + barHeight + padding - badgeTop;
        context.fillStyle = 'rgba(255, 255, 255, 0.96)';
        context.beginPath();
        context.roundRect(x + contentLeft - padding, badgeTop, contentWidth + 2 * padding, badgeHeight, 6);
        context.fill();

        context.fillStyle = '#17212d';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        const labelY = top - labelFontSize / 2 - 4;
        context.fillText('0', x, labelY);
        context.fillText(midpointLabel, x + split, top - labelFontSize / 2 - 4);
        context.fillText(label, x + length, labelY);
        context.fillStyle = '#17212d';
        const tickHeight = Math.max(5, Math.round(fontSize * 0.22));
        for (const tickX of [x, x + split, x + length]) {
            context.fillRect(tickX - 1, top - tickHeight, 2, barHeight + tickHeight * 2);
        }
        context.fillRect(x, top, length, barHeight);
        context.fillStyle = '#fff';
        context.fillRect(x + split, top + 2, length - split - 2, barHeight - 4);
    } finally {
        context.restore();
    }
}
