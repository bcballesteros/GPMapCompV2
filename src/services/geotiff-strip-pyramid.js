import { GeoTiffError } from './geotiff-errors.js';
import { prs92Utm51n } from './geotiff-crs.js';

const tileAxis = 256;
const tileBytes = tileAxis ** 2 * 4;
const storedLimit = 64 * 1024 ** 2;

export function canPrepareGeoTiffStrips(layout, file, policy) {
    const { width, height, heightPerBlock, tiled, samples, alphaMode, compression, predictor, noData } = layout;
    return policy.prepareStrips && typeof CompressionStream === 'function' && typeof DecompressionStream === 'function' &&
        !tiled && samples === 4 && alphaMode === 1 && compression === 5 && predictor === 1 && noData === null &&
        width <= 16384 && height <= 24576 && width * height <= 280000000 && file.size <= 32 * 1024 ** 2 &&
        heightPerBlock <= 8 && Math.ceil(height / heightPerBlock) <= 4096;
}

export function planGeoTiffStripPyramid(levels, crs, file, policy) {
    const { layout, maxEncoded } = levels[0];
    if (levels.length !== 1 || crs.code !== prs92Utm51n.code || maxEncoded > 64 * 1024 ||
        !canPrepareGeoTiffStrips(layout, file, policy)) return null;
    const plan = [];
    const { width, height } = layout;
    for (let step = 1; ; step *= 2) {
        const columns = Math.ceil(width / step);
        const rows = Math.ceil(height / step);
        plan.push({ layout: { width: columns, height: rows, tiled: true, widthPerBlock: tileAxis, heightPerBlock: tileAxis },
            blockWorkBytes: tileBytes + 1024 });
        if (Math.max(columns, rows) <= policy.overviewAxis) return plan;
    }
}

const invalidStrip = () => new GeoTiffError('corrupt', 'An LZW strip is invalid. Obtain a fresh copy or re-export it in a GIS.');

// TIFF LZW uses MSB-first codes with an early width change. Keep both the
// dictionary and the output fixed-size, including for malformed input.
function createBoundedTiffLzwDecoder() {
    const prefix = new Uint16Array(4096);
    const suffix = new Uint8Array(4096);
    const length = new Uint16Array(4096);
    const first = new Uint8Array(4096);
    for (let i = 0; i < 256; i++) {
        suffix[i] = first[i] = i;
        length[i] = 1;
    }
    return (input, output) => {
        const bytes = new Uint8Array(input);
        let index = 0, bits = 0, pending = 0, written = 0;
        let next = 258, width = 9, previous = -1;
        while (true) {
            while (bits < width && index < bytes.length) {
                pending = pending << 8 | bytes[index++];
                bits += 8;
            }
            if (bits < width) throw invalidStrip();
            bits -= width;
            let code = pending >>> bits & ((1 << width) - 1);
            if (code === 257) break;
            if (code === 256) {
                next = 258;
                width = 9;
                previous = -1;
                continue;
            }
            if (code > next || code === next && (previous < 0 || next === 4096)) throw invalidStrip();
            if (previous >= 0 && next < 4096) {
                prefix[next] = previous;
                suffix[next] = code === next ? first[previous] : first[code];
                first[next] = first[previous];
                length[next++] = length[previous] + 1;
                if (width < 12 && next === (1 << width) - 1) width++;
            }
            previous = code;
            let end = written + length[code];
            if (end > output.length) throw invalidStrip();
            written = end;
            while (code >= 258) {
                output[--end] = suffix[code];
                code = prefix[code];
            }
            output[--end] = code;
        }
        if (written !== output.length) throw invalidStrip();
    };
}

function bandForLevel(level, width, height) {
    const columns = Math.ceil(level.layout.width / tileAxis);
    const data = new Uint8Array(columns * tileBytes);
    // Sample pixel centers over exactly the same geographic extent, including
    // levels whose source dimensions are not divisible by the reduction factor.
    const sourceX = Uint16Array.from({ length: level.layout.width },
        (_, x) => Math.floor((x + 0.5) * width / level.layout.width) * 4);
    const sourceY = y => Math.floor((y + 0.5) * height / level.layout.height);
    return { columns, data, sourceX, sourceY, row: 0, tiles: [] };
}

export async function prepareGeoTiffStripPyramid(base, plan, unassociate, progress) {
    const { image, layout } = base;
    const { width, height, heightPerBlock } = layout;
    const decode = createBoundedTiffLzwDecoder();
    const strip = new Uint8Array(width * heightPerBlock * 4);
    const bands = plan.map(level => bandForLevel(level, width, height));
    let stored = 0;
    let percent = 0;
    for (let top = 0; top < height; top += heightPerBlock) {
        const bottom = Math.min(top + heightPerBlock, height);
        const rows = strip.subarray(0, width * (bottom - top) * 4);
        await image.getTileOrStrip(0, top / heightPerBlock, 0, { decode(input) {
            decode(input, rows);
            return strip.buffer;
        } });
        for (let i = 0; i < rows.length; i += 4) {
            const alpha = rows[i + 3];
            if (alpha === 255) continue;
            for (let channel = i; channel < i + 3; channel++) rows[channel] = alpha ? unassociate(rows[channel], alpha) : 0;
        }
        for (const [z, band] of bands.entries()) {
            const { layout: { width: columns, height: levelHeight } } = plan[z];
            const { data, sourceX, sourceY, tiles } = band;
            while (band.row < levelHeight && sourceY(band.row) < bottom) {
                const rowStart = (sourceY(band.row) - top) * width * 4;
                const tileRow = (band.row % tileAxis) * tileAxis * 4;
                for (let x = 0, tile = 0; x < columns; x += tileAxis, tile++) {
                    const end = Math.min(x + tileAxis, columns);
                    const target = tile * tileBytes + tileRow;
                    if (z === 0) {
                        data.set(rows.subarray(rowStart + x * 4, rowStart + end * 4), target);
                    } else {
                        for (let dx = x, dst = target; dx < end; dx++, dst += 4) {
                            const src = rowStart + sourceX[dx];
                            data[dst] = rows[src];
                            data[dst + 1] = rows[src + 1];
                            data[dst + 2] = rows[src + 2];
                            data[dst + 3] = rows[src + 3];
                        }
                    }
                }
                band.row++;
                if (band.row % tileAxis !== 0 && band.row !== levelHeight) continue;
                for (let x = 0; x < band.columns; x++) {
                    const tile = data.subarray(x * tileBytes, (x + 1) * tileBytes);
                    const stream = new Blob([tile]).stream().pipeThrough(new CompressionStream('deflate'));
                    const compressed = await new Response(stream).arrayBuffer();
                    stored += compressed.byteLength;
                    if (stored > storedLimit) throw new GeoTiffError('limit',
                        'Preparing this GeoTIFF exceeded 64 MiB of temporary tile storage. Use a tiled GeoTIFF with internal overviews or clip the raster.');
                    tiles.push(compressed);
                }
                data.fill(0);
            }
        }
        const done = Math.floor(bottom / height * 100);
        if (done >= percent + 5) {
            percent = Math.floor(done / 5) * 5;
            progress(percent);
        }
    }
    return plan.map((level, z) => ({ ...level, tiles: bands[z].tiles }));
}

export async function readPreparedGeoTiffTile({ layout, tiles }, x, y) {
    const columns = Math.ceil(layout.width / tileAxis);
    const compressed = x >= 0 && x < columns && y >= 0 ? tiles[y * columns + x] : undefined;
    if (!compressed) return new Uint8Array(tileBytes);
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}
