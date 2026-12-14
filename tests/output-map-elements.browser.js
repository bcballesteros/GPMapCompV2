import ol from '../src/lib/ol.js';
import { addVectorLayer } from '../src/map/layer-manager.js';
import { calculateOutputScaleBar, drawOutputScaleBar } from '../src/services/output-scale-bar.js';
import { getMap } from '../src/state/store.js';

function check(condition, message) {
    if (!condition) throw new Error(message);
}

async function waitFor(predicate, description) {
    for (let i = 0; i < 400; i++) {
        const result = predicate();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out: ${description}`);
}

const map = getMap();
const targetId = kind => kind === 'export' ? 'mapPreviewMap' : 'sharePreviewMap';
const previewCanvas = kind => document.querySelector(`#${targetId(kind)} canvas[role="img"]`);
const fieldset = kind => document.getElementById(`${kind}MapElements`);
const inputs = kind => [...fieldset(kind).querySelectorAll('input')];
const settings = kind => inputs(kind).map(input => input.checked);
const mapDimensions = () => {
    const size = map.getSize();
    return size.map(dimension => Math.round(dimension * 2560 / Math.max(...size)));
};

function findScaleBar(context, width, height, minimum = 60) {
    const regionWidth = Math.floor(width * 0.2);
    const regionHeight = Math.min(height, 134);
    const regionY = height - regionHeight;
    const data = context.getImageData(0, regionY, regionWidth, regionHeight).data;
    let bar;
    for (let y = 0; y < regionHeight; y++) {
        let run = 0;
        for (let x = 0; x < regionWidth; x++) {
            const offset = (y * regionWidth + x) * 4;
            const dark = data[offset] < 70 && data[offset + 1] < 82 && data[offset + 2] < 94;
            run = dark ? run + 1 : 0;
            if (run >= minimum && (!bar || run > bar.length)) bar = { x: x - run + 1, y: regionY + y, length: run };
        }
    }
    return bar;
}

function verifyComposition(canvas, [north, scale], description, exactArtwork) {
    const [width, height] = mapDimensions();
    const context = canvas.getContext('2d');
    const pixels = context.getImageData(width - 190, 0, 190, 190).data;
    const sawNorth = pixels.some((red, i) => i % 4 === 0 && red < 85 && pixels[i + 1] > 60 && pixels[i + 1] < 155 && pixels[i + 2] > 172);
    const bar = findScaleBar(context, width, height);
    check(sawNorth === north && Boolean(bar) === scale, `${description}: expected north ${north}, scale ${scale}, saw ${sawNorth}, ${JSON.stringify(bar)}`);
    check(canvas.width > width && canvas.height >= height + Math.round(height * 0.025), `${description}: clipped map, legend or footer`);
    const samples = [[2, 2], [width / 2, height / 2], [width + 10, 20], [canvas.width - 5, canvas.height - 5]]
        .map(([x, y]) => Array.from(context.getImageData(Math.round(x), Math.round(y), 1, 1).data));
    check(samples[3][0] < 250 && samples[3][3] === 255, `${description}: missing footer`);
    if (scale) {
        const groupIndex = scaleLabelDraws.findLastIndex((item, index, all) =>
            item.text === '0' && /^\d+(?:\.\d+)?$/.test(all[index + 1]?.text || '') &&
            /^\d+(?:\.\d+)? (?:m|km)$/.test(all[index + 2]?.text || ''));
        check(groupIndex >= 0, `${description}: scale label draws were not captured`);
        const [start, midpoint, endpoint] = scaleLabelDraws.slice(groupIndex, groupIndex + 3);
        check([start, midpoint, endpoint].every(item => item.align === 'center'), `${description}: scale labels are not centered on their ticks`);
        const leftGap = midpoint.x - midpoint.width / 2 - (start.x + start.width / 2);
        const rightGap = endpoint.x - endpoint.width / 2 - (midpoint.x + midpoint.width / 2);
        const fontSize = Number.parseFloat(midpoint.font.match(/(\d+(?:\.\d+)?)px/)[1]);
        const minimumGap = Math.max(6, Math.round(fontSize * 0.28));
        check(leftGap >= minimumGap && rightGap >= minimumGap,
            `${description}: measured label bounds leave insufficient gaps (${leftGap.toFixed(1)}, ${rightGap.toFixed(1)} px; require ${minimumGap}px)`);
    }
    if (exactArtwork) check(JSON.stringify(samples) === JSON.stringify(exactArtwork), `${description}: map, legend or footer samples changed`);
    return samples;
}

async function preview(kind) {
    return waitFor(() => previewCanvas(kind), `${kind} preview: ${document.getElementById(targetId(kind)).nextElementSibling.textContent}`);
}

async function selectElements(kind, selected) {
    inputs(kind).forEach((input, index) => { if (input.checked !== selected[index]) input.click(); });
    return preview(kind);
}

async function open(kind) {
    window.openModal(`${kind}Modal`);
    return preview(kind);
}

async function close(kind) {
    window.closeModal(`${kind}Modal`);
    await waitFor(() => !document.getElementById(`${kind}Modal`).classList.contains('active'), `close ${kind}`);
}

const mime = { png: 'image/png', jpeg: 'image/jpeg', pdf: 'application/pdf' };
async function decode(blob, format) {
    check(blob.type === mime[format], `Unexpected ${format} MIME type ${blob.type}`);
    if (format === 'pdf') {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const header = new TextDecoder().decode(bytes.slice(0, 1024));
        const stream = /\/DCTDecode \/Length (\d+) >>\nstream\n/.exec(header);
        check(header.startsWith('%PDF-1.4') && stream, 'Missing PDF JPEG stream');
        const start = stream.index + stream[0].length;
        blob = new Blob([bytes.slice(start, start + Number(stream[1]))], { type: mime.jpeg });
    }
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close();
    return canvas;
}

function verifyLayout(kind, mobile) {
    const group = fieldset(kind);
    const modal = group.closest('.modal');
    const footer = modal.querySelector('.modal-footer').getBoundingClientRect();
    const groupWidth = group.getBoundingClientRect().width;
    check(groupWidth > 0 && group.scrollWidth <= group.clientWidth + 1, 'Map Elements overflows its fieldset');
    check(footer.bottom <= innerHeight + 1 && footer.width <= innerWidth, 'Modal actions outside viewport');
    check(modal.querySelector('.modal-body').scrollWidth <= modal.querySelector('.modal-body').clientWidth + 1, 'Modal body scrolls horizontally');
    for (const [index, input] of inputs(kind).entries()) {
        check(input.labels[0].textContent.trim() === ['Include North Arrow', 'Include Scale Bar'][index], 'Checkbox accessible label missing');
        if (mobile) check(input.labels[0].getBoundingClientRect().height >= 44, 'Touch target is too short');
    }
}

const coast = new ol.source.Vector();
const background = new ol.layer.Vector({ source: coast, style: new ol.style.Style({ fill: new ol.style.Fill({ color: '#d4e5eb' }) }) });
const land = new ol.source.Vector();
const shore = new ol.layer.Vector({ source: land, style: new ol.style.Style({
    fill: new ol.style.Fill({ color: '#e1e8d5' }), stroke: new ol.style.Stroke({ color: '#809889', width: 2 })
}) });
const polygon = coordinates => new ol.Feature(new ol.geom.Polygon([coordinates]));

function setScene(projection, center, resolution, rotation) {
    map.setView(new ol.View({ projection, center, resolution, rotation }));
    const draw = path => path.map(([x, y]) => [center[0] + x * resolution, center[1] + y * resolution]);
    coast.clear();
    coast.addFeature(polygon(draw([[-1800, -1800], [-1800, 1800], [1800, 1800], [1800, -1800], [-1800, -1800]])));
    land.clear();
    land.addFeature(polygon(draw([[-1400, 95], [-230, 155], [-120, 126], [-55, 48], [48, 11],
        [70, -50], [43, -119], [92, -197], [190, -167], [1400, -210], [1400, 1400], [-1400, 1400], [-1400, 95]])));
    district.setGeometry(new ol.geom.Polygon([draw([[-130, 145], [30, 120], [140, 25], [190, 165], [70, 222], [-130, 145]])]));
    map.renderSync();
}

map.getLayers().clear();
map.addLayer(background);
map.addLayer(shore);
const district = new ol.Feature();
addVectorLayer('Coastal planning area', '#458d77', { features: [{ geometry: { type: 'Polygon' } }] }, [district]);
setScene('EPSG:3857', ol.proj.fromLonLat([121, 14]), 120, 0.38);

const shared = [];
const scaleLabelDraws = [];
const originalFillText = CanvasRenderingContext2D.prototype.fillText;
CanvasRenderingContext2D.prototype.fillText = function(text, x, y, ...rest) {
    const value = String(text);
    scaleLabelDraws.push({ text: value, x, y, align: this.textAlign, font: this.font,
        width: this.measureText(value).width });
    return originalFillText.call(this, text, x, y, ...rest);
};
const fetchOriginal = window.fetch;
window.fetch = (url, options) => {
    if (url === '/api/share') {
        shared.push(JSON.parse(options.body));
        return Promise.resolve(new Response(JSON.stringify({ success: true })));
    }
    return fetchOriginal(url, options);
};

export async function desktopStart() {
    const both = [true, true];
    const original = await open('export');
    verifyLayout('export', false);
    check(settings('export').every(Boolean), 'Export options should be selected by default');
    verifyComposition(original, both, 'Export defaults');
    return true;
}

export function representativeScaleBars() {
    const result = {};
    const center = ol.proj.fromLonLat([121, 14]);
    const dimensions = map.getSize();
    for (const target of [1000, 2000, 5000]) {
        const name = `${target / 1000} km`;
        let resolution = target / 200 * Math.max(...dimensions) / 2560 / Math.cos(14 * Math.PI / 180);
        let frame, scale;
        for (let attempt = 0; attempt < 8; attempt++) {
            setScene('EPSG:3857', center, resolution, 0);
            let frameState;
            const key = map.on('postrender', event => { frameState = event.frameState; });
            map.renderSync();
            ol.Observable.unByKey(key);
            check(frameState, `${name}: rendered frame missing`);
            frame = { transform: frameState.pixelToCoordinateTransform.slice(), size: frameState.size.slice(),
                projection: frameState.viewState.projection };
            scale = calculateOutputScaleBar(frame, 2560, 1440);
            if (scale.meters === target) break;
            resolution *= target / scale.meters;
        }
        check(scale?.meters === target, `${name}: automatic selection produced ${scale?.label}`);
        const canvas = document.createElement('canvas');
        canvas.width = 2560;
        canvas.height = 1440;
        drawOutputScaleBar(canvas.getContext('2d'), frame, canvas.width, canvas.height);
        const index = scaleLabelDraws.findLastIndex((item, i, all) =>
            item.text === '0' && all[i + 1]?.text === scale.midpointLabel && all[i + 2]?.text === scale.label);
        check(index >= 0, `${name}: text bounds were not captured`);
        const [start, midpoint, endpoint] = scaleLabelDraws.slice(index, index + 3);
        const leftGap = midpoint.x - midpoint.width / 2 - (start.x + start.width / 2);
        const rightGap = endpoint.x - endpoint.width / 2 - (midpoint.x + midpoint.width / 2);
        check(leftGap >= 6 && rightGap >= 6, `${name}: measured text bounds are too close (${leftGap}, ${rightGap})`);
        result[name.replace(' ', '-')] = canvas.toDataURL().split(',')[1];
        for (const factor of [0.5, 0.25]) {
            const preview = document.createElement('canvas');
            preview.width = Math.round(canvas.width * factor);
            preview.height = Math.round(canvas.height * factor);
            preview.getContext('2d').drawImage(canvas, 0, 0, preview.width, preview.height);
            result[`${name.replace(' ', '-')}-${factor * 100}pct`] = preview.toDataURL().split(',')[1];
        }
    }
    setScene('EPSG:3857', center, 120, 0.38);
    return result;
}

export function expandDesktop() {
    const original = previewCanvas('export');
    document.getElementById(targetId('export')).click();
    check(document.querySelector('.map-preview-viewer[open] canvas') === original, 'Expanded preview must display the shared canvas');
    verifyComposition(original, [true, true], 'Expanded preview');
    return true;
}

export async function keyboardScale(checked) {
    check(inputs('export')[1].checked === checked, 'Space did not toggle the scale checkbox');
    verifyComposition(await preview('export'), [true, checked], 'Keyboard scale toggle');
    return true;
}

export async function desktop() {
    document.querySelector('.map-preview-viewer [data-action="close"]').click();
    const both = [true, true];
    const artwork = verifyComposition(previewCanvas('export'), both, 'Export after expanded preview');

    for (const selection of [[false, true], both, [true, false], [false, false]]) {
        const canvas = await selectElements('export', selection);
        verifyComposition(canvas, selection, `Export ${selection.join('/')}`, artwork);
    }
    check(document.getElementById('northArrowToggle').checked && document.getElementById('scaleBarToggle').checked,
        'Output settings changed interactive Map Settings');
    await close('export');
    for (const id of ['northArrowToggle', 'scaleBarToggle']) document.getElementById(id).click();
    const interactiveScale = map.getControls().getArray().find(control => control instanceof ol.control.ScaleLine);
    check(document.querySelector('.north-arrow').classList.contains('hidden') && interactiveScale?.getMap() === null,
        'Interactive map elements did not turn off');
    verifyComposition(await open('share'), both, 'Share defaults with interactive elements hidden', artwork);
    check(settings('share').every(Boolean), 'Export changed Share default choices');
    verifyComposition(await selectElements('share', [true, false]), [true, false], 'Share only north arrow', artwork);
    verifyComposition(await selectElements('share', [false, true]), [false, true], 'Share only scale', artwork);
    await close('share');
    verifyComposition(await open('export'), [false, false], 'Reopened Export', artwork);

    // These input events arrive before the first detached render can finish.
    const [north, scale] = inputs('export');
    for (const input of [north, scale, north, scale, scale]) input.click();
    verifyComposition(await preview('export'), [false, true], 'Latest rapid checkbox state', artwork);

    const originalCreate = URL.createObjectURL;
    const originalAnchorClick = HTMLAnchorElement.prototype.click;
    let downloaded;
    URL.createObjectURL = blob => { downloaded = blob; return originalCreate(blob); };
    HTMLAnchorElement.prototype.click = () => {};
    try {
        for (const [format, selection] of [['png', both], ['jpeg', [true, false]], ['pdf', [false, true]]]) {
            await selectElements('export', selection);
            document.querySelector(`input[name="exportFormat"][value="${format}"]`).click();
            downloaded = undefined;
            await window.downloadMap();
            check(downloaded, `${format} download was not produced`);
            const canvas = await decode(downloaded, format);
            verifyComposition(canvas, selection, `Downloaded ${format}`, format === 'png' && artwork);
            await close('export');
            if (format !== 'pdf') await open('export');
        }
    } finally {
        URL.createObjectURL = originalCreate;
        HTMLAnchorElement.prototype.click = originalAnchorClick;
    }

    verifyComposition(await open('share'), [false, true], 'Reopened Share', artwork);
    for (const [format, selection] of [['png', [false, true]], ['jpeg', [false, false]], ['pdf', both]]) {
        verifyComposition(await selectElements('share', selection), selection, `Share preview for ${format}`, artwork);
        document.getElementById('shareFormat').value = format;
        document.getElementById('recipientEmail').value = 'fixture@example.test';
        check(await window.sendMap(), `${format} mocked Share did not complete`);
        const payload = shared.at(-1);
        check(payload.format === format && payload.recipientEmails[0] === 'fixture@example.test', 'Share payload metadata');
        const bytes = Uint8Array.from(atob(payload.imageData), char => char.charCodeAt(0));
        verifyComposition(await decode(new Blob([bytes], { type: mime[format] }), format), selection, `Shared ${format}`, format === 'png' && artwork);
    }
    check(shared.length === 3, 'Unexpected Share API calls');
    verifyLayout('share', false);
    return true;
}

export async function responsive(kind, dpr, portrait) {
    await waitFor(() => map.getSize()?.every((dimension, i) => Math.abs(dimension - [map.getTargetElement().clientWidth, map.getTargetElement().clientHeight][i]) < 2),
        'workspace map size settled');
    check(devicePixelRatio === dpr, 'Requested DPR was not applied');
    setScene('EPSG:4326', [18, 62], 0.001, -0.42);
    const canvas = await open(kind);
    await selectElements(kind, [true, true]);
    verifyLayout(kind, true);
    const output = previewCanvas(kind) || canvas;
    verifyComposition(output, [true, true], `${kind}, DPR ${dpr}`);
    const [width, height] = mapDimensions();
    check((height > width) === portrait, 'Unexpected map orientation');

    const smaller = document.createElement('canvas');
    smaller.width = Math.round(output.width / 2);
    smaller.height = Math.round(output.height / 2);
    const context = smaller.getContext('2d');
    context.drawImage(output, 0, 0, smaller.width, smaller.height);
    check(findScaleBar(context, Math.round(width / 2), Math.round(height / 2), 24), 'Uniform resizing lost the scale graphic');
    fieldset(kind).scrollIntoView({ block: 'nearest' });
    return smaller.toDataURL().split(',')[1];
}

export async function unavailableScale() {
    await close('share');
    setScene('EPSG:4326', [0, 0], 0.6, 0);
    window.openModal('shareModal');
    const placeholder = document.getElementById('sharePreviewPlaceholder');
    await waitFor(() => placeholder.dataset.state === 'error', 'scale bar feedback');
    check(placeholder.textContent.includes('clear Include Scale Bar'), 'Preview feedback does not identify the scale option');
    document.getElementById('recipientEmail').value = 'fixture@example.test';
    check(!await window.sendMap() && shared.length === 3 && document.getElementById('shareFeedback').textContent.includes('clear Include Scale Bar'),
        'Share transmitted an uncalibrated scale or failed to explain the error');
    verifyComposition(await selectElements('share', [true, false]), [true, false], 'Share recovered when scale cleared');
    await close('share');
    return true;
}

export { close };
