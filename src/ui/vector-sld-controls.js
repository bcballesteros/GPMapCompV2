import { applyImportedVectorStyle, isImportedVectorStyle, switchVectorStyleMode } from '../map/vector-sld-symbology.js';
import { getLayerRecord } from '../state/store.js';
import { updateManagedLayerStyle } from '../map/layer-manager.js';
import { importedStyleFormat } from '../map/symbology-common.js';
import { bindStyleImport, importedModeLabel, styleImportMarkup } from './sld-controls.js';

export const vectorSldMarkup = `<div class="control-row polygon-mode-row"><label><span>Styling</span><select class="vector-style-mode" aria-label="Vector styling mode"><option value="manual">Manual</option><option value="imported" disabled>Imported Style</option></select></label></div>
${styleImportMarkup('vector', '<span class="vector-sld-hint polygon-sld-status" hidden>Opacity remains editable. Choose Manual to edit saved marker or line settings.</span>')}`;

export function syncVectorSldControls(item, record) {
    const mode = item.querySelector('.vector-style-mode');
    if (!mode) return;
    const imported = isImportedVectorStyle(record);
    const format = importedStyleFormat(record.symbology);
    const option = mode.querySelector('[value="imported"]');
    option.disabled = !format;
    option.textContent = importedModeLabel(format);
    mode.value = imported ? 'imported' : 'manual';
    item.querySelector('.vector-manual-controls').disabled = imported;
    item.querySelector('.vector-sld-hint').hidden = !imported;
}

export function bindVectorSldControls(item, record) {
    bindStyleImport(item, record, { prefix: 'vector', apply: applyImportedVectorStyle });
    item.querySelector('.vector-style-mode').addEventListener('change', event => {
        if (switchVectorStyleMode(record, event.target.value)) updateManagedLayerStyle(item.dataset.layerName);
    });
    syncVectorSldControls(item, record);
}

window.addEventListener('gpmap:layerstylechange', event => {
    const name = event.detail?.layerName;
    const item = [...document.querySelectorAll('.layer-item')].find(entry => entry.dataset.layerName === name);
    const record = getLayerRecord(name);
    if (item && record) syncVectorSldControls(item, record);
});
