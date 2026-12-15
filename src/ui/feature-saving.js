import { closeModal, openModal } from './modal.js';
import { showToast } from './toast.js';
import {
    downloadFeatureSaveFile,
    getDefaultFeatureSaveBasename,
    getFeatureSaveFilename,
    getSavableFeatureItems,
    loadFeatureSaveFile
} from '../services/feature-save-service.js';

const CATEGORY_LABELS = {
    annotations: 'Annotations',
    drawings: 'Drawings',
    measurements: 'Measurements'
};

const TYPE_LABELS = {
    point: 'Point',
    line: 'Line',
    polygon: 'Polygon',
    freehand: 'Freehand',
    distance: 'Distance',
    area: 'Area'
};

let saveItems = [];

function setSaveButtonState(isDisabled) {
    const saveButton = document.getElementById('featureSaveConfirmBtn');
    if (!saveButton) {
        return;
    }

    saveButton.setAttribute('aria-disabled', isDisabled ? 'true' : 'false');
    saveButton.classList.toggle('is-disabled', isDisabled);
}

function getFeatureLabel(item, typeCounts) {
    if (item.category === 'annotations') {
        return item.feature.get('text') || 'Untitled annotation';
    }

    const type = TYPE_LABELS[item.type] || 'Feature';
    typeCounts[item.category][item.type] = (typeCounts[item.category][item.type] || 0) + 1;
    return `${type} ${typeCounts[item.category][item.type]}`;
}

function updateSelectionState() {
    const checkboxes = [...document.querySelectorAll('#featureSaveItems input[type="checkbox"]')];
    const selectedCount = checkboxes.filter((checkbox) => checkbox.checked).length;
    const selectAll = document.getElementById('featureSaveSelectAll');

    if (selectAll) {
        selectAll.checked = checkboxes.length > 0 && selectedCount === checkboxes.length;
        selectAll.indeterminate = selectedCount > 0 && selectedCount < checkboxes.length;
    }
    setSaveButtonState(selectedCount === 0);
    const status = document.getElementById('featureSaveSelectionStatus');
    if (status) {
        status.textContent = `${selectedCount} of ${checkboxes.length} selected`;
    }
    const helper = document.getElementById('featureSaveSelectionHelper');
    if (helper) {
        helper.hidden = selectedCount > 0;
    }
}

function renderSaveItems() {
    const container = document.getElementById('featureSaveItems');
    if (!container) return;

    const typeCounts = { annotations: {}, drawings: {}, measurements: {} };
    container.replaceChildren();
    for (const [category, title] of Object.entries(CATEGORY_LABELS)) {
        const items = saveItems.filter((item) => item.category === category);
        if (!items.length) continue;
        const group = document.createElement('section');
        group.className = 'feature-save-group';
        const heading = document.createElement('h3');
        heading.textContent = title;
        group.append(heading);
        for (const item of items) {
            const row = document.createElement('label');
            row.className = 'feature-save-item';
            row.title = getFeatureLabel(item, typeCounts);
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.value = item.id;
            checkbox.addEventListener('change', updateSelectionState);
            const label = document.createElement('span');
            label.className = 'feature-save-item-label';
            label.textContent = row.title;
            row.append(checkbox, label);
            group.append(row);
        }
        container.append(group);
    }
    updateSelectionState();
}

function setFilenameError(input, message = '') {
    input.setAttribute('aria-invalid', String(Boolean(message)));
    document.getElementById('featureSaveFilenameError').textContent = message;
}

function updateFilenameClear(input) {
    const clear = document.getElementById('featureSaveClear');
    if (clear) clear.hidden = !input.value;
}

function clearFilename(input) {
    input.value = '';
    setFilenameError(input);
    updateFilenameClear(input);
    input.focus();
}

export function openFeatureSaveDialog() {
    saveItems = getSavableFeatureItems();
    if (!saveItems.length) {
        showToast('No Features Available', 'No features available to save.', 'info', 2200);
        return;
    }
    const input = document.getElementById('featureSaveBasename');
    input.value = getDefaultFeatureSaveBasename();
    input.setSelectionRange(0, 0);
    setFilenameError(input);
    updateFilenameClear(input);
    renderSaveItems();
    openModal('featureSaveModal');
}

export function selectAllFeatureSaveItems(event) {
    document.querySelectorAll('#featureSaveItems input[type="checkbox"]').forEach((checkbox) => {
        checkbox.checked = event.target.checked;
    });
    updateSelectionState();
}

export function saveSelectedFeatures() {
    const selectedIds = new Set([...document.querySelectorAll('#featureSaveItems input[type="checkbox"]:checked')].map((checkbox) => checkbox.value));
    if (!selectedIds.size) {
        updateSelectionState();
        showToast('Select Features', 'Select at least one feature to save.', 'info', 2200);
        return;
    }

    const input = document.getElementById('featureSaveBasename');
    let filename;
    try {
        filename = getFeatureSaveFilename(input.value);
    } catch (error) {
        setFilenameError(input, error.message);
        input.focus();
        return;
    }

    try {
        downloadFeatureSaveFile({ itemIds: selectedIds }, filename);
        closeModal('featureSaveModal');
        showToast('Features Saved', 'Selected features were saved to a GeoJSON file.', 'success');
    } catch (error) {
        showToast('Save Failed', error.message || 'The features could not be saved.', 'error', 3000);
    }
}

export function showFeatureLoadResult(counts) {
    const total = counts.annotations + counts.drawings + counts.measurements;
    if (total === 0 && counts.skipped === 0) {
        showToast('No Features Found', 'The selected file does not contain any saved features.', 'warning');
    } else if (total === 0) {
        showToast('Features Already Loaded', 'These features are already loaded.', 'info', 2800);
    } else if (counts.skipped > 0) {
        showToast('Features Loaded', `${total} new feature${total === 1 ? '' : 's'} loaded; ${counts.skipped} duplicate${counts.skipped === 1 ? '' : 's'} skipped.`, 'success', 3200);
    } else {
        showToast('Features Loaded', `${total} feature${total === 1 ? '' : 's'} loaded and ready to edit.`, 'success');
    }
}

export function loadFeaturesFromFile(event) {
    const input = event.target;
    const file = input.files?.[0];
    if (!file) return;

    loadFeatureSaveFile(file)
        .then(showFeatureLoadResult)
        .catch((error) => {
            showToast('Load Failed', error.message || 'The selected file could not be loaded.', 'error', 3500);
        })
        .finally(() => {
            input.value = '';
        });
}

export function initializeFeatureSaving() {
    document.getElementById('featureSaveSelectAll')?.addEventListener('change', selectAllFeatureSaveItems);
    document.getElementById('featureSaveFileInput')?.addEventListener('change', loadFeaturesFromFile);
    const input = document.getElementById('featureSaveBasename');
    input?.addEventListener('input', () => {
        setFilenameError(input);
        updateFilenameClear(input);
    });
    document.getElementById('featureSaveClear')?.addEventListener('click', (event) => {
        event.preventDefault();
        clearFilename(input);
    });
    input?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.isComposing) {
            event.preventDefault();
            saveSelectedFeatures();
        }
    });
}
