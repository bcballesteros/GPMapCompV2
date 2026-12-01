import { pointRasterCost, SLD_LIMITS as limits } from './sld-importer.js';
import { QML_POLYGON_BRUSHES, QT_BRUSH_SIZE } from './polygon-patterns.js';

// Strip the fixed QGIS export declaration before handing any XML to DOMParser.
const qgisDoctype = /^((?:<\?xml[ \t\r\n]+[^?]*\?>)?[ \t\r\n]*)<!DOCTYPE[ \t\r\n]+qgis[ \t\r\n]+PUBLIC[ \t\r\n]+(['"])http:\/\/mrcc\.com\/qgis\.dtd\2[ \t\r\n]+(['"])SYSTEM\3[ \t\r\n]*>/;
const units = new Map([['Pixel', 1], ['MM', 96 / 25.4], ['Point', 96 / 72], ['Inch', 96]]);
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const types = new Map([['marker', 'point'], ['line', 'line'], ['fill', 'polygon']]);
const classes = { point: 'SimpleMarker', line: 'SimpleLine', polygon: 'SimpleFill' };
const equality = /^\s*"((?:[^"\\]|"")+)"\s*=\s*'((?:[^'\\]|'')*)'\s*$/u;
const reservedFields = new Set(['__proto__', 'prototype', 'constructor']);
const attr = (node, key, fallback = null) => node.getAttribute(key) ?? fallback;
const fail = message => { throw new Error(message); };

function child(node, name, required = false) {
    const found = [...node.children].filter(entry => entry.tagName === name && !entry.namespaceURI);
    if (found.length > 1 || (required && !found.length)) fail(`Expected one ${name} in QML ${node.tagName}.`);
    return found[0];
}

function number(raw, name, min = -Infinity, max = Infinity) {
    if (raw === null || !decimal.test(raw.trim())) fail(`Invalid QML ${name}: expected a number.`);
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max) fail(`QML ${name} is outside its supported range.`);
    return value;
}

function flag(raw, name) {
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
    fail(`Invalid QML ${name}: expected true or false.`);
}

function choice(raw, allowed, name) {
    if (!allowed.includes(raw)) fail(`Unsupported QML ${name}: ${raw ?? '(missing)'}. Use ${allowed.join(' or ')}.`);
    return raw;
}

function length(props, name, max) {
    const unit = props.get(`${name}_unit`) ?? 'MM';
    if (!units.has(unit)) fail(`Unsupported QML unit "${unit}" for ${name}. Use pixels, millimeters, points or inches.`);
    return number(props.get(name) ?? null, name, 0, max / units.get(unit)) * units.get(unit);
}

function color(raw, name) {
    const rgba = /^(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3})(?:,rgb:(.+))?$/.exec(raw ?? '');
    if (/^#[\da-f]{6}$/i.test(raw ?? '')) return { color: raw.toUpperCase(), opacity: 1 };
    if (!rgba || rgba.slice(1, 5).some(channel => Number(channel) > 255)) fail(`Invalid or unsupported QML ${name}: use an RGB color.`);
    const bytes = rgba.slice(1, 5).map(Number);
    let opacity = bytes[3] / 255;
    if (rgba[5]) {
        const channels = rgba[5].split(',').map(value => number(value, name, 0, 1));
        if (channels.length !== 4 || channels.some((value, i) => Math.abs(value * 255 - bytes[i]) > 0.501)) {
            fail(`Invalid QML RGB channels for ${name}.`);
        }
        opacity = channels[3];
    }
    return { color: `#${bytes.slice(0, 3).map(n => n.toString(16).padStart(2, '0')).join('').toUpperCase()}`, opacity };
}

function checkEffects(node) {
    for (const entry of node.children) {
        if (entry.tagName === 'effect' && flag(attr(entry, 'enabled', '1'), 'effect state')) {
            fail('QML paint effects are unsupported. Disable the effect in QGIS and save the style again.');
        }
        if (!['data_defined_properties', 'data-defined-properties'].includes(entry.tagName)) continue;
        for (const option of entry.querySelectorAll('Option[name="active"], prop[k="active"]')) {
            if (flag(attr(option, option.tagName === 'Option' ? 'value' : 'v'), 'data-defined state')) {
                fail('Active QML data-defined properties are unsupported. Disable the overrides in QGIS.');
            }
        }
    }
}

function layerProperties(layer) {
    const modern = child(layer, 'Option');
    const legacy = [...layer.children].filter(node => node.tagName === 'prop');
    // Some QGIS releases write both encodings. QGIS reads the Option map first.
    if (modern && attr(modern, 'type') !== 'Map') fail('Expected a QML Option map or legacy prop list.');
    const props = new Map();
    for (const node of modern ? modern.children : legacy) {
        const name = attr(node, modern ? 'name' : 'k');
        const value = attr(node, modern ? 'value' : 'v');
        if (node.namespaceURI || node.tagName !== (modern ? 'Option' : 'prop') || node.children.length
            || !name || value === null || props.has(name)) fail('Invalid or duplicate QML symbol property.');
        props.set(name, value);
    }
    return props;
}

const ignoredUnits = names => names.flatMap(name => [`${name}_unit`, `${name}_map_unit_scale`]);
const commonProperties = ['joinstyle', 'offset', ...ignoredUnits(['offset'])];
const outlineProperties = ['outline_color', 'outline_style', 'outline_width', ...ignoredUnits(['outline_width'])];
const allowedProperties = {
    point: new Set([...commonProperties, ...outlineProperties, 'name', 'color', 'size', 'angle', 'cap_style',
        'scale_method', 'horizontal_anchor_point', 'vertical_anchor_point', ...ignoredUnits(['size'])]),
    polygon: new Set([...commonProperties, ...outlineProperties, 'color', 'style', 'border_width_map_unit_scale']),
    line: new Set([...commonProperties, 'line_color', 'line_style', 'line_width', 'capstyle', 'width_map_unit_scale',
        'use_custom_dash', 'customdash', 'draw_inside_polygon', 'ring_filter', 'align_dash_pattern',
        'tweak_dash_pattern_on_corners', 'dash_pattern_offset', 'trim_distance_start', 'trim_distance_end',
        ...ignoredUnits(['line_width', 'customdash', 'dash_pattern_offset', 'trim_distance_start', 'trim_distance_end'])])
};

function paint(props, colorKey, enabled) {
    const raw = props.get(colorKey);
    if (!enabled && raw === undefined) return { enabled, color: '#000000', opacity: 1 };
    return { enabled, ...color(raw, colorKey) };
}

function stroke(props, geometry) {
    const prefix = geometry === 'line' ? 'line' : 'outline';
    const enabled = choice(props.get(`${prefix}_style`) ?? 'solid', ['solid', 'no'], `${prefix} style`) === 'solid';
    const max = geometry === 'point' ? limits.pointStrokeWidth : 100;
    const width = enabled ? length(props, `${prefix}_width`, max) : 0;
    const lineJoin = choice(props.get('joinstyle') ?? 'bevel', ['bevel', 'miter', 'round'], 'stroke join');
    const cap = choice(props.get(geometry === 'point' ? 'cap_style' : 'capstyle') ?? 'square', ['flat', 'square', 'round'], 'stroke cap');
    // Qt's zero-width pen draws one device pixel. Approximate with one CSS px.
    return { ...paint(props, `${prefix}_color`, enabled), width: enabled && width === 0 ? 1 : width,
        lineJoin, lineCap: cap === 'flat' ? 'butt' : cap };
}

function normalizeSymbol(node, geometry, useLevels, budget) {
    checkEffects(node);
    const buffer = child(node, 'buffer');
    if ((buffer && flag(attr(buffer, 'enabled', '0'), 'symbol buffer state'))
        || number(attr(node, 'extent_buffer', '0'), 'symbol extent buffer') !== 0
        || flag(attr(node, 'is_animated', '0'), 'symbol animation state')
        || flag(attr(node, 'renderer_should_use_levels', '0'), 'symbol levels')
        || (geometry === 'polygon' && flag(attr(node, 'force_rhr', '0'), 'polygon winding'))) {
        fail('Disable QML symbol buffering, animation, symbol levels and forced polygon winding before import.');
    }
    if (geometry === 'polygon' && [...node.children].some(entry => entry.namespaceURI
        || !['layer', 'buffer', 'effect', 'data_defined_properties', 'data-defined-properties'].includes(entry.tagName))) {
        fail('Unsupported QML polygon symbol setting. Use SimpleFill layers without additional symbol settings.');
    }
    const layers = [...node.children].filter(entry => entry.tagName === 'layer' && !entry.namespaceURI);
    if (geometry !== 'polygon' && layers.length !== 1) fail('Use exactly one simple symbol layer per QML symbol.');
    if (!layers.length || layers.length > limits.symbolizersPerRule || (budget.layers += layers.length) > limits.symbolizers) {
        fail(`QML symbol layer limit: 1–${limits.symbolizersPerRule} per symbol, ${limits.symbolizers} per file.`);
    }
    const opacity = number(attr(node, 'alpha', '1'), 'symbol opacity', 0, 1);
    return layers.map(layer => normalizeLayer(layer, geometry, opacity, useLevels, budget)).filter(Boolean);
}

function normalizeLayer(layer, geometry, opacity, useLevels, budget) {
    if (attr(layer, 'class') !== classes[geometry]) fail(`Unsupported QML symbol layer "${attr(layer, 'class')}". Use ${classes[geometry]}.`);
    const enabled = flag(attr(layer, 'enabled', '1'), 'symbol layer state');
    if (!enabled && geometry !== 'polygon') fail('Enable the simple symbol layer in QGIS or disable its category.');
    if (attr(layer, 'selectiveMaskingSet')) fail('QML symbol layer masking is unsupported. Remove the mask settings in QGIS.');
    checkEffects(layer);
    for (const entry of layer.children) {
        if (!['Option', 'prop', 'effect', 'data_defined_properties', 'data-defined-properties'].includes(entry.tagName)) fail(`Unsupported QML symbol layer setting: ${entry.tagName}.`);
    }
    const props = layerProperties(layer);
    for (const key of props.keys()) {
        if (!allowedProperties[geometry].has(key)) fail(`Unsupported QML ${classes[geometry]} property: ${key}.`);
    }
    const offset = props.get('offset') ?? (geometry === 'line' ? '0' : '0,0');
    const components = offset.split(',');
    if (components.length !== (geometry === 'line' ? 1 : 2)
        || components.some(value => number(value, 'offset') !== 0)) fail('QML symbol offsets are unsupported. Set the offset to zero.');
    const outline = stroke(props, geometry);
    if (geometry === 'line') {
        if (outline.enabled && flag(props.get('use_custom_dash') ?? '0', 'custom dash state')) fail('Custom QML dashes are unsupported. Use a solid line.');
        if (outline.enabled && ['trim_distance_start', 'trim_distance_end'].some(key => number(props.get(key) ?? '0', key) !== 0)) {
            fail('QML line trimming is unsupported. Set the trim distances to zero.');
        }
        return { type: geometry, opacity, stroke: outline };
    }
    if (geometry === 'polygon') {
        const rawPass = attr(layer, 'pass', '0');
        if (!/^\d+$/.test(rawPass)) fail('QML drawing passes must be nonnegative integers.');
        const pass = number(rawPass, 'drawing pass', 0, limits.symbolizers - 1);
        const style = choice(props.get('style') ?? 'solid', ['solid', 'no', ...QML_POLYGON_BRUSHES], 'fill style');
        const fill = paint(props, 'color', style !== 'no');
        if (QML_POLYGON_BRUSHES.includes(style)) {
            fill.pattern = { mark: style, size: QT_BRUSH_SIZE, rotation: 0, opacity: 1,
                fill: { enabled: true, color: fill.color, opacity: 1 },
                stroke: { enabled: false, color: '#000000', opacity: 1, width: 0 } };
            const key = JSON.stringify([fill.pattern, fill.opacity * opacity]);
            budget.patterns.add(key);
            if (budget.patterns.size * (QT_BRUSH_SIZE * 2) ** 2 > limits.patternPixels) {
                fail('QML pattern resource budget exceeded. Reduce the number of unique patterns.');
            }
        }
        return enabled ? { type: geometry, opacity, fill, stroke: outline, ...(useLevels ? { pass } : {}) } : null;
    }
    const shape = choice(props.get('name'), ['circle', 'square'], 'marker shape');
    const size = length(props, 'size', limits.pointSize);
    if (size <= 0) fail('QML marker size must be greater than zero.');
    if ((props.get('horizontal_anchor_point') ?? '1') !== '1' || (props.get('vertical_anchor_point') ?? '1') !== '1') {
        fail('QML marker anchors must be centered.');
    }
    const rotation = number(props.get('angle') ?? '0', 'marker angle', -360, 360);
    const fill = paint(props, 'color', true);
    // QGIS applies symbol opacity to each paint before combining fill and outline.
    fill.opacity *= opacity;
    outline.opacity *= opacity;
    return { type: geometry, opacity: 1, shape, size, rotation, fill, stroke: outline };
}

function readCategory(node) {
    const raw = attr(node, 'value');
    const type = attr(node, 'type') || null;
    if (raw === null || node.children.length) fail('QML grouped category values are unsupported. Use one scalar value per category.');
    if (type === 'NULL') {
        if (raw !== 'NULL') fail('Invalid QML default category value.');
        return { fallback: true, literal: null };
    }
    // QGIS uses the same rendering key for null and an empty string.
    if ((type === null || type === 'string') && raw === '') return { fallback: true, literal: null };
    if (type === null || type === 'string') return { literal: raw, legacy: type === null };
    if (type === 'bool') return { literal: flag(raw, 'boolean category value') };
    if (type === 'double') return { literal: number(raw, 'numeric category value') };
    if (type === 'long' || type === 'ulong') {
        const value = number(raw, 'integer category value', type === 'ulong' ? 0 : -Infinity);
        if (!/^[+-]?\d+$/.test(raw) || !Number.isSafeInteger(value)) fail('QML integer categories must be within the JavaScript safe integer range.');
        return { literal: value };
    }
    fail(`Unsupported QML category type: ${type}. Use string, numeric or boolean values.`);
}

function readRuleTree(renderer, symbols, budget) {
    const root = child(renderer, 'rules', true);
    if (!root.children.length || [...root.attributes].some(attribute => attribute.name !== 'key')) {
        fail('QML RuleRenderer requires a root rules container with no filter or symbol. Move root styling to a child rule.');
    }
    const keys = new Set();
    let count = 0;
    const read = (node, path) => {
        if (node.tagName !== 'rule' || node.namespaceURI) fail('Expected a rule in the QML RuleRenderer tree.');
        if (++count > limits.rules) fail(`QML RuleRenderer supports up to ${limits.rules} rules.`);
        const ruleKey = attr(node, 'key') || null;
        const id = ruleKey ? `qml:rule:key:${ruleKey}` : `qml:rule:path:${path}`;
        if (keys.has(id)) fail(`Duplicate QML rule key: ${ruleKey}.`);
        keys.add(id);
        const label = attr(node, 'label', '');
        if ([...node.attributes].some(attribute => !['key', 'label', 'filter', 'symbol', 'checkstate', 'description',
            'scalemindenom', 'scalemaxdenom'].includes(attribute.name))) {
            fail(`Unsupported setting on QML rule "${label}". Save with simple equality rules in QGIS.`);
        }
        if (['scalemindenom', 'scalemaxdenom'].some(key => number(attr(node, key, '0'), 'rule scale') !== 0)) {
            fail(`QML rule "${label}" uses a scale range. Clear its minimum and maximum scales in QGIS.`);
        }
        const filter = attr(node, 'filter', '').trim();
        const match = equality.exec(filter);
        const field = match?.[1].replaceAll('""', '"');
        if (filter && (!field?.trim() || reservedFields.has(field))) {
            fail(`Unsupported QML expression on rule "${label}". Use "field" = 'text' or leave the filter empty.`);
        }
        const name = attr(node, 'symbol');
        const symbol = symbols.get(name);
        if (name !== null && !symbol) fail(`Missing or repeated QML symbol reference "${name}" on rule "${label}".`);
        if (symbol) symbols.delete(name);
        return { id, ruleKey, label, symbolName: name, enabled: flag(attr(node, 'checkstate', '1'), 'rule state'),
            condition: match ? { field, value: match[2].replaceAll("''", "'") } : null,
            symbolizers: symbol ? normalizeSymbol(symbol, 'polygon', true, budget) : [],
            children: [...node.children].map((entry, index) => read(entry, `${path}.${index}`)) };
    };
    const children = [...root.children].map((node, index) => read(node, String(index)));
    if (symbols.size) fail('QML RuleRenderer contains unreferenced symbols. Remove unused symbols in QGIS.');
    return { key: attr(root, 'key'), children };
}

function parseXml(xml) {
    if (typeof xml !== 'string' || !xml.trim() || new TextEncoder().encode(xml).length > limits.bytes) {
        fail('QML must be nonempty and no larger than 1 MiB.');
    }
    xml = xml.replace(/^\uFEFF/, '').replace(qgisDoctype, '$1');
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) fail('Only the standard QGIS DOCTYPE is allowed. Entity declarations and internal subsets are unsupported.');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.doctype || doc.getElementsByTagNameNS('*', 'parsererror').length) fail('Malformed QML XML.');
    const root = doc.documentElement;
    if (root?.tagName !== 'qgis' || root.namespaceURI) fail('Expected a QGIS <qgis> root in the .qml file.');
    let count = 0;
    const inspect = (node, depth) => {
        if (node.nodeType === 7) fail('XML processing instructions are unsupported in QML.');
        if (node.nodeType !== 1 && node !== doc) return;
        if (node !== doc && (++count > limits.elements || depth > limits.depth)) fail('QML parsing complexity limit exceeded.');
        for (const childNode of node.childNodes) inspect(childNode, depth + 1);
    };
    inspect(doc, 0);
    return root;
}

export function parseQml(xml) {
    const root = parseXml(xml);
    const renderer = child(root, 'renderer-v2', true);
    const type = choice(attr(renderer, 'type'), ['singleSymbol', 'categorizedSymbol', 'RuleRenderer'], 'renderer');
    const categorized = type === 'categorizedSymbol';
    const ruleBased = type === 'RuleRenderer';
    const useLevels = flag(attr(renderer, 'symbollevels', '0'), 'symbol levels');
    if (['blendMode', 'featureBlendMode'].some(key => (child(root, key)?.textContent.trim() ?? '0') !== '0')) {
        fail('QML layer and feature blend modes must be Normal.');
    }
    if (number(child(root, 'layerOpacity')?.textContent ?? '1', 'layer opacity') !== 1
        || number(child(root, 'layerTransparency')?.textContent ?? '0', 'layer transparency') !== 0
        || number(child(root, 'transparencyLevelInt')?.textContent ?? '255', 'transparency level') !== 255) {
        fail('Save the QML with full layer opacity. Set the layer opacity in Map Composer after import.');
    }
    if (['forceraster', 'enableorderby'].some(key => flag(attr(renderer, key, '0'), key))
        || flag(attr(root, 'hasScaleBasedVisibilityFlag', '0'), 'scale-based visibility')
        || number(attr(renderer, 'referencescale', '-1'), 'reference scale') > 0) {
        fail('Disable QML rasterization, feature ordering and scale-dependent styling before import.');
    }
    checkEffects(root);
    checkEffects(renderer);
    if (['rotation', 'sizescale'].some(key => child(renderer, key)?.getAttribute('field'))) fail('QML field-driven rotation and size are unsupported.');
    const attribute = categorized ? attr(renderer, 'attr') : null;
    if (categorized && (!attribute?.trim() || reservedFields.has(attribute))) {
        fail('Choose a valid QML classification field in QGIS.');
    }
    const symbols = new Map();
    for (const node of child(renderer, 'symbols', true).children) {
        const name = attr(node, 'name');
        if (node.tagName !== 'symbol' || node.namespaceURI || !name || symbols.has(name)) fail('Invalid or duplicate QML symbol name.');
        symbols.set(name, node);
    }
    const categories = categorized ? [...child(renderer, 'categories', true).children] : [];
    if (symbols.size === 0 || symbols.size > limits.rules || (categorized && (!categories.length || categories.length > limits.rules))) {
        fail(`QML requires 1–${limits.rules} rules and symbols.`);
    }
    const budget = { layers: 0, patterns: new Set() };
    const base = { format: 'qml', qmlVersion: attr(root, 'version'), title: 'Imported QML', attribute };
    const layerGeometry = child(root, 'layerGeometryType')?.textContent.trim();
    if (ruleBased) {
        if ((layerGeometry !== undefined && layerGeometry !== '2')
            || [...symbols.values()].some(symbol => attr(symbol, 'type') !== 'fill')) {
            fail('QML renderer RuleRenderer is supported only for polygons and multipolygons.');
        }
        const allowed = ['rules', 'symbols', 'rotation', 'sizescale', 'effect', 'data_defined_properties', 'data-defined-properties', 'orderby'];
        for (const entry of renderer.children) {
            if (entry.namespaceURI || !allowed.includes(entry.tagName)) fail(`Unsupported QML RuleRenderer setting: ${entry.tagName}.`);
        }
        return { ...base, geometryType: 'polygon', ruleTree: readRuleTree(renderer, symbols, budget) };
    }
    if (!categorized && (symbols.size !== 1 || !symbols.has('0'))) fail('QML singleSymbol requires one symbol named 0.');
    let geometryType;
    const references = new Set();
    const points = new Map();
    const rules = (categorized ? categories : [null]).map(node => {
        const name = node ? attr(node, 'symbol') : '0';
        if (node && (node.tagName !== 'category' || node.namespaceURI)) fail('Expected a QML category.');
        const symbol = symbols.get(name);
        if (!symbol || references.has(name)) fail(`Missing or repeated QML symbol reference: ${name ?? '(empty)'}.`);
        references.add(name);
        const geometry = types.get(attr(symbol, 'type'));
        if (!geometry || (geometryType && geometry !== geometryType)) fail('QML symbols must use one supported geometry family.');
        if (useLevels && geometry !== 'polygon') fail('QML symbol levels are supported only for polygons and multipolygons.');
        geometryType = geometry;
        const value = node ? readCategory(node) : { literal: null };
        const enabled = !node || flag(attr(node, 'render', 'true'), 'category state');
        const label = (node && attr(node, 'label')) || (value.fallback ? 'All other values' : String(value.literal ?? 'Single symbol'));
        const symbolizers = enabled || geometry === 'polygon' ? normalizeSymbol(symbol, geometry, useLevels, budget) : [];
        if (enabled && geometry === 'point') points.set(JSON.stringify(symbolizers[0]), pointRasterCost(symbolizers[0]));
        return { ...value, name, label, enabled, symbolizers: enabled ? symbolizers : [] };
    });
    if ([...points.values()].reduce((sum, pixels) => sum + pixels, 0) > limits.pointPixels) {
        fail('QML point raster budget exceeded. Reduce marker sizes or category count.');
    }
    if (layerGeometry !== undefined && layerGeometry !== String(['point', 'line', 'polygon'].indexOf(geometryType))) {
        fail('QML layer geometry and renderer symbols are incompatible.');
    }
    return { ...base, geometryType, rules };
}
