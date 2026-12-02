import { ANNOTATION_LAYER_ID } from '../config/constants.js';
import ol from '../lib/ol.js';
import { getCurrentLayerName, getLayerRecord, getMap, getState } from '../state/store.js';
import { findLayerNameByLayer } from '../map/layer-manager.js';
import { updateManagedLayerStyle } from '../map/layer-manager.js';
import { showToast } from '../ui/toast.js';

function getLabelTargetLayerName() {
    const currentLayerName = getCurrentLayerName();
    if (currentLayerName && currentLayerName !== ANNOTATION_LAYER_ID) {
        return currentLayerName;
    }

    const activeLayer = document.querySelector('.layer-item.active .layer-name');
    return activeLayer?.textContent || null;
}

export function toggleSelectedLayerLabels() {
    const layerName = getLabelTargetLayerName();
    if (!layerName) {
        showToast('No Layer Selected', 'Select a vector layer first.', 'warning', 2000);
        return;
    }

    const record = getLayerRecord(layerName);
    if (!record || record.isWMS || record.isRaster) {
        showToast('Labels Unavailable', 'Labels are only available for uploaded vector layers.', 'warning', 2200);
        return;
    }

    if (!record.labelField) {
        showToast('No Label Field', 'This layer does not have a usable label field.', 'warning', 2200);
        return;
    }

    record.labelsVisible = !record.labelsVisible;
    updateManagedLayerStyle(layerName);
    syncLabelsToggle();
}

export function syncLabelsToggle() {
    const uploadedLayers = Object.entries(getState().uploadedLayers)
        .filter(([layerName, record]) => layerName !== ANNOTATION_LAYER_ID && record && !record.isWMS && !record.isRaster);

    const allLayersToggle = document.getElementById('labelsToggle');
    if (allLayersToggle) {
        allLayersToggle.checked = uploadedLayers.some(([, record]) => record.labelsVisible);
    }

    const selectedLayerToggle = document.getElementById('featureLabelsToggle');
    if (selectedLayerToggle) {
        const layerName = getLabelTargetLayerName();
        const record = layerName ? getLayerRecord(layerName) : null;
        const isEligibleLayer = Boolean(record && !record.isWMS && !record.isRaster && record.labelField);
        selectedLayerToggle.checked = Boolean(isEligibleLayer && record.labelsVisible);
        selectedLayerToggle.disabled = !isEligibleLayer;
    }
}

export function applyLabelsVisibility(isVisible) {
    const map = getMap();
    const uploadedLayers = getState().uploadedLayers;

    map.getLayers().forEach((layer) => {
        if (!(layer instanceof ol.layer.Vector)) {
            return;
        }

        const layerName = findLayerNameByLayer(layer);
        if (!layerName || layerName === ANNOTATION_LAYER_ID) {
            return;
        }

        const record = uploadedLayers[layerName];
        if (!record || record.isWMS || record.isRaster) {
            return;
        }

        record.labelsVisible = isVisible && Boolean(record.labelField);
        updateManagedLayerStyle(layerName);
    });

    syncLabelsToggle();
}
