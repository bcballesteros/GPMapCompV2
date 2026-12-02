import { GeoTIFF, getDecoder } from 'geotiff';
import { GeoTiffError, workerRetry } from './geotiff-errors.js';
import { validateGeoTiffFile } from './geotiff-policy.js';
import { readRasterCrs } from './geotiff-crs.js';
import { openRemoteCogSource } from './geotiff-remote.js';
import { canPrepareGeoTiffStrips, planGeoTiffStripPyramid, prepareGeoTiffStripPyramid } from './geotiff-strip-pyramid.js';

const corrupt = (detail, cause) => new GeoTiffError('corrupt', `${detail} Obtain a fresh copy or re-export it from a GIS.`, { cause });
const integer = value => Number.isSafeInteger(value) && value > 0;

async function readTiff(operation, context) {
    try {
        return await operation();
    } catch (error) {
        if (error instanceof GeoTiffError) throw error;
        throw corrupt(context, error);
    }
}

// geotiff.js probes 1024 bytes for an IFD, even near EOF. Clip that
// speculative read, and charge every metadata read against the budget.
function boundedReader(size, policy, readBytes) {
    let remaining = policy.metadataBytes;
    return {
        metadata: true,
        async fetch(slices, signal) {
            return Promise.all(slices.map(async ({ offset, length }) => {
                if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size || !integer(length)) {
                    throw corrupt('A TIFF byte range points outside the file.');
                }
                const bytes = Math.min(length, size - offset);
                if (this.metadata && (remaining -= length) < 0) {
                    throw new GeoTiffError('limit', 'TIFF metadata exceeds the device limit. Re-export a smaller tiled raster.');
                }
                if (!this.metadata && bytes > policy.blockBytes) {
                    throw new GeoTiffError('limit', 'A stored block exceeds the device limit. Re-export using 256 or 512 pixel tiles.');
                }
                if (!this.metadata && bytes !== length) throw corrupt('A raster block extends beyond the end of the file.');
                return readBytes(offset, bytes, this.metadata, signal);
            }));
        }
    };
}

async function readLocalBytes(file, offset, bytes) {
    try {
        const buffer = await file.slice(offset, offset + bytes).arrayBuffer();
        if (buffer.byteLength !== bytes) throw new Error('The file returned an incomplete byte range.');
        return buffer;
    } catch (cause) {
        throw new GeoTiffError('file', 'Copy or download the file to a local folder and select it again. Check that the file is accessible and has not moved.', { cause });
    }
}

function checkDimensions(width, height, policy, canPrepare) {
    if (width > policy.axis || height > policy.axis || width * height > policy.pixels && !canPrepare) {
        const count = width * height;
        if (width <= policy.axis && height <= policy.axis && width * height > policy.pixels && policy.stripPreparationUnavailable) {
            throw new GeoTiffError('limit', `Raster dimensions are ${width.toLocaleString()} × ${height.toLocaleString()} (${count.toLocaleString()} pixels). Large strip TIFF preparation is disabled because this browser does not report device memory. Use a qualified HTTPS browser with reported memory, or enable VITE_GEOTIFF_PREPARE_UNKNOWN_MEMORY=true only for an approved workstation deployment.`);
        }
        throw new GeoTiffError('limit', `Raster dimensions are ${width.toLocaleString()} × ${height.toLocaleString()} (${count.toLocaleString()} pixels). This device allows ${policy.axis.toLocaleString()} pixels per axis and ${policy.pixels.toLocaleString()} total pixels. Clip or resample the raster in a GIS to fit these limits, then export as a tiled GeoTIFF or COG with internal overviews.`);
    }
}

function checkLayout(image, policy) {
    const directory = image.fileDirectory;
    const tag = name => directory.getValue(name);
    const subfile = tag('NewSubfileType') ?? 0;
    if (![0, 1].includes(subfile) || directory.hasTag('SubIFDs') || directory.hasTag('Orientation') && tag('Orientation') !== 1) {
        throw new GeoTiffError('format', 'Re-export with standard orientation and tiled overviews in the main TIFF directory chain.');
    }
    const width = image.getWidth();
    const height = image.getHeight();
    if (!integer(width) || !integer(height)) throw corrupt('The TIFF dimensions are invalid.');
    checkDimensions(width, height, policy, policy.prepareStrips);

    const samples = image.getSamplesPerPixel();
    const bits = tag('BitsPerSample');
    const formats = tag('SampleFormat');
    const extra = tag('ExtraSamples');
    const color = tag('PhotometricInterpretation');
    const alphaMode = samples === 4 ? extra?.[0] : undefined;
    if (![1, 3, 4].includes(samples) || bits?.length !== samples || !bits.every(bit => bit === 8) ||
        (formats && (formats.length !== samples || !formats.every(format => format === 1))) ||
        (tag('PlanarConfiguration') ?? 1) !== 1 ||
        (samples === 1 ? ![0, 1].includes(color) : color !== 2) ||
        (samples === 4 ? extra?.length !== 1 || ![1, 2].includes(alphaMode) : extra?.length)) {
        throw new GeoTiffError('format', 'Export unsigned 8-bit grayscale, interleaved RGB, or RGB with a declared straight or premultiplied alpha band.');
    }
    const compression = tag('Compression') ?? 1;
    const predictor = tag('Predictor') ?? 1;
    if (![1, 5, 8, 32946].includes(compression) || ![1, 2].includes(predictor) ||
        (compression === 1 && predictor !== 1) || (tag('FillOrder') ?? 1) !== 1) {
        throw new GeoTiffError('format', 'Export uncompressed, LZW, or Deflate TIFF with a supported horizontal predictor.');
    }
    const noData = image.getGDALNoData();
    if (noData !== null && (!Number.isInteger(noData) || noData < 0 || noData > 255)) {
        throw new GeoTiffError('format', 'Use a NoData value from 0 to 255 for unsigned 8-bit imagery.');
    }

    const tiled = directory.hasTag('TileOffsets');
    const widthPerBlock = image.getTileWidth();
    const heightPerBlock = image.getTileHeight();
    const blockBytes = widthPerBlock * heightPerBlock * samples;
    if (!integer(widthPerBlock) || !integer(heightPerBlock)) throw corrupt('The strip or tile dimensions are invalid.');
    if (blockBytes > policy.blockBytes || (tiled && (widthPerBlock > policy.tileAxis || heightPerBlock > policy.tileAxis))) {
        throw new GeoTiffError('limit', `A stored strip or tile exceeds the ${policy.blockBytes / (1024 * 1024)} MiB decoded block limit or the supported tile dimensions. Export with 256 or 512 pixel tiles.`);
    }
    if (tiled ? !directory.hasTag('TileByteCounts') || directory.hasTag('StripOffsets') :
        !directory.hasTag('StripOffsets') || !directory.hasTag('StripByteCounts') || directory.hasTag('TileByteCounts') ||
        directory.hasTag('TileWidth') || directory.hasTag('TileLength')) {
        throw corrupt('The TIFF strip or tile layout is inconsistent.');
    }
    return { width, height, samples, color, alphaMode, noData, compression, predictor, tiled, subfile, widthPerBlock, heightPerBlock };
}

async function checkBlockTable(image, layout, size, policy) {
    const { width, height, widthPerBlock, heightPerBlock, samples, tiled, compression } = layout;
    const count = Math.ceil(width / widthPerBlock) * Math.ceil(height / heightPerBlock);
    // Each entry needs at least a short offset and byte count. Check before
    // materializing the arrays so pathological strip counts cannot allocate.
    if (count * 4 > policy.metadataBytes) {
        throw new GeoTiffError('limit', 'The TIFF block index exceeds the device metadata limit. Re-export a smaller tiled raster.');
    }
    const tags = image.fileDirectory;
    const offsets = await tags.loadValue(tiled ? 'TileOffsets' : 'StripOffsets');
    const sizes = await tags.loadValue(tiled ? 'TileByteCounts' : 'StripByteCounts');
    if (offsets?.length !== count || sizes?.length !== count) throw corrupt('Invalid TIFF block index.');
    let maxEncoded = 0;
    let firstBlock = Infinity;
    for (let i = 0; i < count; i++) {
        const offset = offsets[i];
        const bytes = sizes[i];
        const rows = tiled ? heightPerBlock : Math.min(heightPerBlock, height - i * heightPerBlock);
        if (offset === 0 && bytes === 0) throw new GeoTiffError('format', 'Sparse TIFF blocks are unsupported. Re-export with all strips or tiles written.');
        if (bytes > policy.blockBytes) throw new GeoTiffError('limit', 'An encoded TIFF block exceeds the device limit. Re-export using 256 or 512 pixel tiles.');
        if (!integer(offset) || offset < 8 || !integer(bytes) || offset + bytes > size ||
            (compression === 1 && bytes !== widthPerBlock * rows * samples)) {
            throw corrupt('A TIFF block has an invalid location or byte size.');
        }
        maxEncoded = Math.max(maxEncoded, bytes);
        firstBlock = Math.min(firstBlock, offset);
    }
    return { maxEncoded, firstBlock };
}

function checkExtent(image, reference) {
    const tags = image.fileDirectory;
    const scale = tags.getValue('ModelPixelScale');
    const tie = tags.getValue('ModelTiepoint');
    const matrix = tags.getValue('ModelTransformation');
    if (matrix) {
        if (scale || tie || matrix.length !== 16 || !matrix.every(Number.isFinite) ||
            !(matrix[0] > 0 && matrix[5] < 0) || [1, 2, 4, 6, 8, 9, 12, 13, 14].some(index => matrix[index] !== 0) || matrix[15] !== 1) {
            throw new GeoTiffError('format', 'Re-export with a north-up affine transform.');
        }
    } else if (scale || tie || !reference) {
        if (scale?.length !== 3 || tie?.length !== 6 || !scale.every(Number.isFinite) || !tie.every(Number.isFinite) ||
            !(scale[0] > 0 && scale[1] > 0) || tie.slice(0, 3).some(value => value !== 0)) {
            throw new GeoTiffError('format', 'Re-export with a north-up pixel scale and a single tie point at the upper-left pixel.');
        }
    } else {
        return reference;
    }
    const extent = image.getBoundingBox();
    if (!extent.every(Number.isFinite) || !(extent[0] < extent[2] && extent[1] < extent[3])) {
        throw corrupt('The raster extent is invalid.');
    }
    if (reference && extent.some((coordinate, index) => {
        const axis = index % 2;
        const tolerance = (reference[axis + 2] - reference[axis]) * 1e-6;
        return Math.abs(coordinate - reference[index]) > tolerance;
    })) throw new GeoTiffError('format', 'Rebuild internal overviews to match the base image extent.');
    return extent;
}

export async function openGeoTiff(file, policy) {
    validateGeoTiffFile(file, policy);
    const reader = boundedReader(file.size, policy, (offset, length) => readLocalBytes(file, offset, length));
    return inspectGeoTiff(reader, file.size, policy, file);
}

export async function openRemoteCog(url, policy) {
    const source = await openRemoteCogSource(url, policy);
    const remotePolicy = { ...policy, prepareStrips: false };
    const reader = boundedReader(source.size, remotePolicy, source.readBytes);
    return inspectGeoTiff(reader, source.size, remotePolicy);
}

async function inspectGeoTiff(reader, size, policy, file) {
    const header = new DataView((await reader.fetch([{ offset: 0, length: 8 }]))[0]);
    const byteOrder = header.getUint16(0);
    const magic = header.getUint16(2, byteOrder === 0x4949);
    if (![0x4949, 0x4d4d].includes(byteOrder) || ![42, 43].includes(magic)) {
        throw new GeoTiffError('format', 'This file does not have a TIFF signature. Export it as a GeoTIFF in a GIS.');
    }
    if (magic === 43) throw new GeoTiffError('format', 'BigTIFF is unsupported. Export classic TIFF.');
    const tiff = await readTiff(() => GeoTIFF.fromSource(reader), 'The TIFF header could not be read.');
    const levels = [];
    const seen = new Set();
    let offset = tiff.firstIFDOffset;
    let firstBlock = Infinity;
    let lastDirectoryEnd = 0;
    let extent, crs;
    while (offset) {
        if (seen.has(offset)) throw corrupt('The TIFF directory chain contains a loop.');
        if (levels.length >= policy.directories) {
            throw new GeoTiffError('limit', 'The TIFF directory chain exceeds the device limit. Export one image with fewer internal overview levels.');
        }
        seen.add(offset);
        const image = await readTiff(() => tiff.getImage(levels.length), 'A TIFF image directory could not be read.');
        const layout = await readTiff(() => checkLayout(image, policy), 'TIFF image tags could not be read.');
        if (!file) {
            if (!layout.tiled) throw new GeoTiffError('format', 'Remote COGs require internal tiles. Export a Cloud Optimized GeoTIFF.');
            const count = new DataView((await reader.fetch([{ offset, length: 2 }]))[0]).getUint16(0, tiff.littleEndian);
            lastDirectoryEnd = Math.max(lastDirectoryEnd, offset + 6 + count * 12);
        }
        const base = levels[0]?.layout;
        checkDimensions(layout.width, layout.height, policy, file && !base && canPrepareGeoTiffStrips(layout, file, policy));
        const previous = levels.at(-1)?.layout;
        if (!base) {
            if (layout.subfile) throw new GeoTiffError('format', 'Export the full-resolution image in the first TIFF directory.');
            crs = readRasterCrs(image);
            extent = await readTiff(() => checkExtent(image), 'GeoTIFF georeferencing tags could not be read.');
        } else {
            if (layout.subfile !== 1 || !base.tiled || !layout.tiled ||
                layout.width >= previous.width || layout.height > previous.height ||
                Math.abs(layout.height - base.height * layout.width / base.width) > 1 ||
                layout.samples !== base.samples || layout.color !== base.color || layout.noData !== null && layout.noData !== base.noData ||
                layout.alphaMode !== base.alphaMode ||
                image.fileDirectory.hasTag('GeoKeyDirectory') && readRasterCrs(image).code !== crs.code) {
                throw new GeoTiffError('format', 'Export one image with matching tiled internal overviews.');
            }
            await readTiff(() => checkExtent(image, extent), 'GeoTIFF overview georeferencing tags could not be read.');
            layout.noData = base.noData;
        }
        const blocks = await readTiff(() => checkBlockTable(image, layout, size, policy), 'The TIFF block index could not be read.');
        const { maxEncoded } = blocks;
        firstBlock = Math.min(firstBlock, blocks.firstBlock);
        const blockWorkBytes = maxEncoded + layout.widthPerBlock * layout.heightPerBlock * layout.samples;
        if (image.fileDirectory.hasTag('GDAL_METADATA')) {
            await readTiff(() => image.getGDALMetadata(0), 'The GDAL metadata could not be read.');
        }
        levels.push({ image, layout, maxEncoded, blockWorkBytes });
        offset = image.fileDirectory.nextIFDByteOffset;
    }
    if (!levels.length) throw corrupt('The TIFF contains no raster image directory.');
    if (!file && lastDirectoryEnd > firstBlock) {
        throw new GeoTiffError('format', 'Remote COG image directories must precede the tile data. Export an optimized tiled COG.');
    }

    const { width, height, samples } = levels[0].layout;
    const coarsest = levels.at(-1).layout;
    const pixels = width * height;
    const needsOverviews = (pixels > policy.noOverviewPixels || pixels * samples > policy.noOverviewBytes) &&
        (levels.length === 1 || Math.max(coarsest.width, coarsest.height) > policy.overviewAxis);
    const plan = file && needsOverviews ? planGeoTiffStripPyramid(levels, crs, file, policy) : null;
    checkDimensions(width, height, policy, Boolean(plan));
    if (needsOverviews && !plan) {
        throw new GeoTiffError('limit', `Export as a tiled GeoTIFF or COG. Build internal tiled overviews down to ${policy.overviewAxis} pixels or less on the longest side, or clip or resample the raster in a GIS.`);
    }
    reader.metadata = false;
    const [west, south, east, north] = extent;
    const displayLevels = (plan ?? levels).slice().reverse();
    const pixelAspects = displayLevels.map(({ layout }) => ((east - west) / layout.width) / ((north - south) / layout.height));
    if (pixelAspects.some(ratio => !(ratio >= 1 / policy.maxPixelAspect && ratio <= policy.maxPixelAspect))) {
        throw new GeoTiffError('limit', 'Pixel width and height differ too much for safe reprojection. Resample to square pixels.');
    }
    const prepare = plan && (progress => readTiff(
        () => prepareGeoTiffStripPyramid(levels[0], plan, unassociate, progress).then(prepared => prepared.reverse()),
        'A compressed TIFF strip could not be decoded.'));
    return { metadata: { width, height, samples, encodedBytes: size, projectionCode: crs.code, crsLabel: crs.label, extent, overviewCount: levels.length - 1,
        preparedOverviewCount: plan ? plan.length - 1 : 0,
        reprojectionRatio: Math.max(1, ...pixelAspects),
        blockWorkBytes: displayLevels.map(level => level.blockWorkBytes),
        dimensions: displayLevels.map(({ layout }) => [layout.width, layout.height]),
        tileSizes: displayLevels.map(({ layout }) => layout.tiled ? [layout.widthPerBlock, layout.heightPerBlock]
            : [Math.min(256, layout.width), Math.min(256, layout.height)]) }, levels: plan ? null : displayLevels, prepare };
}

const unassociate = (channel, alpha) => Math.min(255, Math.round(channel * 255 / alpha));

export async function readGeoTiffTile(level, x, y, tileWidth, tileHeight, signal) {
    const { image, layout } = level;
    const { width, height, samples, tiled, widthPerBlock, heightPerBlock, color, noData, alphaMode } = layout;
    const left = x * tileWidth;
    const top = y * tileHeight;
    const right = Math.min(left + tileWidth, width);
    const bottom = Math.min(top + tileHeight, height);
    const output = new Uint8Array(tileWidth * tileHeight * 4);
    // Process one storage block at a time. A virtual strip tile may span
    // many rows, and each source strip is decoded at its full width.
    for (let row = top; row < bottom; ) {
        const stripEnd = Math.min((Math.floor(row / heightPerBlock) + 1) * heightPerBlock, height);
        const end = Math.min(stripEnd, bottom);
        const rows = tiled ? heightPerBlock : stripEnd - Math.floor(row / heightPerBlock) * heightPerBlock;
        const expected = widthPerBlock * rows * samples;
        const pool = {
            bindParameters: (compression, parameters) => ({
                async decode(buffer) {
                    let decoder;
                    try {
                        decoder = await getDecoder(compression, parameters);
                    } catch (cause) {
                        throw new GeoTiffError('module', workerRetry, { cause });
                    }
                    const decoded = await decoder.decode(buffer);
                    if (decoded.byteLength !== expected) throw corrupt('A TIFF block decoded to an unexpected size.');
                    return decoded;
                }
            })
        };
        const raster = await readTiff(() => image.readRasters({ window: [left, row, right, end], interleave: true, pool, signal }),
            'A compressed TIFF block could not be decoded.');
        for (let dy = row; dy < end; dy++) {
            let target = ((dy - top) * tileWidth) * 4;
            let source = (dy - row) * (right - left) * samples;
            for (let dx = left; dx < right; dx++, target += 4, source += samples) {
                const r = raster[source];
                const g = samples === 1 ? r : raster[source + 1];
                const b = samples === 1 ? r : raster[source + 2];
                // Compare NoData against the stored samples before unassociating RGB.
                const alpha = r === noData && g === noData && b === noData ? 0 : samples === 4 ? raster[source + 3] : 255;
                if (alphaMode === 1 && alpha < 255) {
                    if (alpha > 0) {
                        output[target] = unassociate(r, alpha);
                        output[target + 1] = unassociate(g, alpha);
                        output[target + 2] = unassociate(b, alpha);
                        output[target + 3] = alpha;
                    }
                    continue;
                }
                output[target] = color === 0 ? 255 - r : r;
                output[target + 1] = color === 0 ? 255 - g : g;
                output[target + 2] = color === 0 ? 255 - b : b;
                output[target + 3] = alpha;
            }
        }
        row = end;
    }
    return output;
}
