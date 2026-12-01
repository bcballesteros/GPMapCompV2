import { parseSld, SLD_LIMITS, validateSldFile } from '../map/sld-importer.js';
import { parseQml } from '../map/qml-importer.js';
import { getPolygonLegendDescriptors } from '../map/polygon-symbology.js';
import { getImportedVectorLegendDescriptors } from '../map/vector-sld-symbology.js';
import { createImportedVectorStyle } from '../map/vector-sld-style.js';
import { createPolygonFeatureStyle } from '../map/style-factory.js';
import { invalidateSymbology } from '../map/symbology-common.js';
import { getLayerRecord } from '../state/store.js';
import { updateManagedLayerStyle } from '../map/layer-manager.js';
import { renderPolygonLegendSymbol } from './polygon-legend-symbol.js';
import { renderImportedVectorLegendSymbol } from './vector-sld-legend-symbol.js';

export function styleImportMarkup(prefix, hint = '') {
    return `<div class="control-row control-row-stack polygon-sld-row">
        <button type="button" class="${prefix}-sld-import btn-secondary">Import Style</button>
        <input type="file" class="${prefix}-sld-input" accept=".sld,.qml" hidden>
        <span class="style-import-formats">Supported formats: SLD (.sld) and QML (.qml)</span>
        <span class="${prefix}-sld-status polygon-sld-status" role="status" aria-live="polite"></span>
        ${hint}
    </div>`;
}

export function importedModeLabel(format) {
    return format ? `Imported ${format.toUpperCase()}` : 'Imported Style';
}

function parserFor(file) {
    if (/\.sld$/i.test(file.name)) {
        validateSldFile(file);
        return parseSld;
    }
    if (!/\.qml$/i.test(file.name)) throw new Error('Choose an SLD (.sld) or QML (.qml) file.');
    if (!Number.isFinite(file.size) || file.size <= 0 || file.size > SLD_LIMITS.bytes) {
        throw new Error('QML files must be nonempty and no larger than 1 MiB.');
    }
    return parseQml;
}

function preflight(candidate, name) {
    const descriptors = candidate.isPolygonLayer ? getPolygonLegendDescriptors(candidate, name)
        : getImportedVectorLegendDescriptors(candidate, name);
    const scratch = document.createElement('span');
    for (const { symbols } of descriptors) {
        for (const symbol of symbols) {
            if (candidate.isPolygonLayer) createPolygonFeatureStyle(symbol, candidate.color);
            else createImportedVectorStyle(symbol).getImage()?.getImage(1);
        }
        if (candidate.isPolygonLayer) renderPolygonLegendSymbol(scratch, symbols);
        else renderImportedVectorLegendSymbol(scratch, symbols);
        scratch.replaceChildren();
    }
}

// The polygon's single color and stroke objects also back legacy control aliases.
// Stage the import without changing those shared objects or the current cache.
function stageImport(record, apply, parsed, name, fileName) {
    const candidate = { ...record };
    if (record.isPolygonLayer && record.symbology) {
        candidate.symbology = { ...record.symbology, savedCategorized: { ...record.symbology.savedCategorized } };
    }
    const report = apply(candidate, parsed, fileName);
    preflight(candidate, name);
    return { config: candidate.symbology, report };
}

function commitImport(record, name, config) {
    const previous = record.symbology;
    const previousStyle = record.layer.getStyle();
    record.symbology = config;
    try {
        updateManagedLayerStyle(name);
    } catch (error) {
        record.symbology = previous;
        invalidateSymbology(record);
        if (record.layer.getStyle() !== previousStyle) record.layer.setStyle(previousStyle);
        throw error;
    }
}

export function bindStyleImport(item, record, { prefix, apply }) {
    const button = item.querySelector(`.${prefix}-sld-import`);
    const input = item.querySelector(`.${prefix}-sld-input`);
    const status = item.querySelector(`.${prefix}-sld-status`);
    let latest = 0;
    button.addEventListener('click', event => { event.stopPropagation(); input.click(); });
    input.addEventListener('change', async () => {
        const file = input.files?.[0];
        if (!file) return;
        input.value = '';
        const request = ++latest;
        const name = item.dataset.layerName;
        const layer = record.layer;
        const style = layer.getStyle();
        const currentTarget = () => request === latest && item.isConnected && item.dataset.layerName === name
            && getLayerRecord(name) === record && record.layer === layer;
        const current = () => currentTarget() && layer.getStyle() === style;
        button.setAttribute('aria-busy', 'true');
        status.textContent = 'Reading style…';
        status.dataset.error = 'false';
        let committing = false;
        try {
            const parse = parserFor(file);
            const xml = await file.text();
            if (!current()) return;
            const parsed = parse(xml);
            const { config, report } = stageImport(record, apply, parsed, name, file.name);
            const format = importedModeLabel(config.provenance.type);
            const details = [
                `${format}${parsed.title !== format ? ` · ${parsed.title}` : ''} · ${report.ruleCount} ${parsed.format === 'qml' && parsed.attribute ? 'categories' : 'rules'}, ${report.matchedFeatures} matched${parsed.attribute ? ` on ${parsed.attribute}` : ''}.`,
                report.disabledFeatures && `${report.disabledFeatures} matched a disabled category.`,
                report.fallbackFeatures && `${report.fallbackFeatures} matched the default category.`,
                report.unmatchedFeatures && `${report.unmatchedFeatures} unmatched features have no symbol.`,
                report.unmatchedRules && `${report.unmatchedRules} rules have no matches.`
            ].filter(Boolean).join(' ');
            if (!current()) return;
            committing = true;
            commitImport(record, name, config);
            status.textContent = details;
        } catch (error) {
            if (!currentTarget() || (!committing && !current())) return;
            status.dataset.error = 'true';
            status.textContent = `Style import failed. ${error.message} Existing styling preserved.`;
        } finally {
            if (request === latest) {
                button.removeAttribute('aria-busy');
                if (status.textContent === 'Reading style…') status.textContent = '';
            }
        }
    });
}
