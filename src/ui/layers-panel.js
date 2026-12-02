import { bindPolygonControls, polygonModeMarkup, polygonLegendMarkup } from './polygon-controls.js';
import { bindVectorSldControls, vectorSldMarkup } from './vector-sld-controls.js';
import { ensurePolygonSymbology, setPolygonCategoryColor } from '../map/polygon-symbology.js';
import { DEFAULT_LINE_STROKE_WIDTH, DEFAULT_POLYGON_STROKE_WIDTH, DEFAULT_POINT_SIZE } from '../config/constants.js';
import { canShowRasterLayer, canZoomToLayer, fitLayerToView, removeManagedLayer, updateManagedLayerStyle } from '../map/layer-manager.js';
import { getGeoTiffPolicy, rasterVisibilityLimitMessage } from '../services/geotiff-policy.js';
import { notifySmartHelp } from './smart-help.js';
import { getMap, getLayerRecord, getUploadedLayers, renameLayerRecord, setCurrentLayerName } from '../state/store.js';
import { commitLayerOpacity as commitLayerOpacityValue, updateLayerOpacity as updateLayerOpacityValue } from '../tools/transparency-tool.js';
import { bindVectorColorPickers, colorSwatchMarkup } from './vector-color-picker.js';
import { showToast } from './toast.js';
import { syncLabelAttributeControl } from './sidebar.js';
import { confirmDestructiveAction } from './confirmation-dialog.js';
import { syncVectorLegend, vectorLegendMarkup } from './vector-legend.js';
import { isLayerNameTruncated } from '../utils/layer-name-layout.js';
import { layerSourceType, layerSubtitle, topToBottomLayers } from '../utils/layer-list-layout.js';
import { applyOverlayOrder, eligibleOverlays, isOverlayOrderUpdating } from '../map/overlay-order.js';
import { bindLayerReorder } from './layer-reorder.js';

let layerNameTooltipElement = null;
let layerNameTooltipListenersBound = false;
let layerNameTooltipAnchor = null;
let activeLayerRenamePopover = null;
let floatingLayerRoot = null;
let activeLayerActionsOverlay = null;

function ensureFloatingLayerRoot() {
    if (floatingLayerRoot?.isConnected) {
        return floatingLayerRoot;
    }

    floatingLayerRoot = document.createElement('div');
    floatingLayerRoot.setAttribute('data-layer-floating-root', 'true');
    Object.assign(floatingLayerRoot.style, {
        position: 'fixed',
        inset: '0',
        zIndex: '1600',
        pointerEvents: 'none'
    });
    document.body.appendChild(floatingLayerRoot);
    return floatingLayerRoot;
}

function clampFloatingPosition(value, min, max) {
    if (max < min) {
        return min;
    }

    return Math.min(Math.max(value, min), max);
}

function positionFloatingElement(trigger, element) {
    if (!(trigger instanceof HTMLElement) || !(element instanceof HTMLElement)) {
        return;
    }

    const viewportPadding = 12;
    const viewport = trigger.closest('.is-drawer-open') && window.visualViewport?.scale === 1
        ? window.visualViewport : null;
    const viewportTop = viewport?.offsetTop ?? 0;
    const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
    const triggerRect = trigger.getBoundingClientRect();
    const elementRect = element.getBoundingClientRect();
    const gap = 5;

    let left = triggerRect.right + gap;
    if (left + elementRect.width > window.innerWidth - viewportPadding) {
        left = triggerRect.left - gap - elementRect.width;
    }

    let top = triggerRect.top;
    if (top + elementRect.height > viewportBottom - viewportPadding) {
        top = viewportBottom - viewportPadding - elementRect.height;
    }

    element.style.left = `${clampFloatingPosition(left, viewportPadding, window.innerWidth - viewportPadding - elementRect.width)}px`;
    element.style.top = `${clampFloatingPosition(top, viewportTop + viewportPadding, viewportBottom - viewportPadding - elementRect.height)}px`;
}

function mountFloatingElement(trigger, element, displayValue) {
    const root = ensureFloatingLayerRoot();
    const owner = trigger.closest('.is-drawer-open') || document.body;
    if (root.parentElement !== owner) owner.appendChild(root);
    root.appendChild(element);
    Object.assign(element.style, {
        position: 'fixed',
        left: '0',
        top: '0',
        display: displayValue,
        pointerEvents: 'auto'
    });
    positionFloatingElement(trigger, element);
}

function unmountLayerActionsOverlay() {
    const activeOverlay = activeLayerActionsOverlay;
    if (!activeOverlay) {
        return;
    }

    const {
        menu,
        dropdown,
        onWindowResize,
        onSidebarScroll
    } = activeOverlay;

    window.removeEventListener('resize', onWindowResize, true);
    document.removeEventListener('scroll', onSidebarScroll, true);

    dropdown.style.position = '';
    dropdown.style.left = '';
    dropdown.style.top = '';
    dropdown.style.display = '';
    dropdown.style.pointerEvents = '';

    if (menu?.isConnected) {
        menu.appendChild(dropdown);
    } else {
        dropdown.remove();
    }

    activeLayerActionsOverlay = null;
}

function syncLayerActionsOverlay(menu) {
    if (!(menu instanceof HTMLElement)) {
        unmountLayerActionsOverlay();
        return;
    }

    const dropdown = menu.querySelector('.layer-actions-dropdown');
    const trigger = menu.querySelector('.layer-actions-trigger');
    if (!(dropdown instanceof HTMLElement) || !(trigger instanceof HTMLElement)) {
        unmountLayerActionsOverlay();
        return;
    }

    if (activeLayerActionsOverlay?.menu !== menu) {
        unmountLayerActionsOverlay();

        const onReposition = () => positionFloatingElement(trigger, dropdown);
        activeLayerActionsOverlay = {
            menu,
            dropdown,
            trigger,
            onWindowResize: onReposition,
            onSidebarScroll: onReposition
        };

        window.addEventListener('resize', onReposition, true);
        document.addEventListener('scroll', onReposition, true);
    }

    mountFloatingElement(trigger, dropdown, 'flex');
}

function getLayerActionsMenuForTarget(target) {
    if (!(target instanceof Element)) {
        return null;
    }

    const inlineMenu = target.closest('.layer-actions-menu');
    if (inlineMenu) {
        return inlineMenu;
    }

    if (activeLayerActionsOverlay?.dropdown?.contains(target)) {
        return activeLayerActionsOverlay.menu;
    }

    return null;
}

function getEmptyStateMarkup() {
    return `
        <div class="empty-state">
            <div class="empty-state-icon" aria-hidden="true"><i class="fas fa-layer-group"></i></div>
            <div class="empty-state-title">No layers in this workspace</div>
            <div class="empty-state-text">Use Add Geospatial Data to add an uploaded dataset, WMS layer, or Geoportal layer, then start styling, inspecting, and exporting your map composition.</div>
            <div class="empty-state-formats">Supported: Shapefile (.zip), KML (.kml), GeoJSON (.geojson/.json), CSV (.csv), vector GeoPackage (.gpkg), WMS, and Geoportal layers.</div>
        </div>
    `;
}

const LAYER_ACTIONS = [
    { id: 'zoom', label: 'Zoom to Layer' },
    { id: 'rename', label: 'Rename' },
    { id: 'remove', label: 'Remove Layer', destructive: true }
];

// Record identity survives display-name changes; moving cards preserves controls.
const cardRecords = new WeakMap();
let observedLayerGroup = null;
let observedMap = null;
let reorderCleanup = null;

function getLayerList() {
    return document.getElementById('layerList');
}

function ensureLayerArea(operational = false) {
    const root = getLayerList();
    const className = operational ? 'operational-layer-list' : 'map-layer-list';
    let body = root.querySelector('.' + className);
    if (!body) {
        const heading = document.createElement('div');
        heading.className = 'map-layers-heading';
        heading.innerHTML = operational ? '<span>Operational Layers</span>' : '<span>Map Layers</span><span class="map-layers-direction">Top &rarr; Bottom</span>';
        body = document.createElement('div');
        body.className = className;
        body.setAttribute('role', 'group');
        body.setAttribute('aria-label', operational ? 'Operational Layers' : 'Map Layers, top to bottom');
        const before = operational ? null : root.querySelector('.map-layers-heading');
        root.insertBefore(heading, before);
        root.insertBefore(body, before);
        if (!operational) reorderCleanup = bindLayerReorder(body, {
            getLayer: card => cardRecords.get(card)?.layer,
            onDragState: () => { hideLayerNameTooltip(); syncLayerListOrder(); },
            getOrder: () => {
                const eligible = new Set(eligibleOverlays(getUploadedLayers()));
                return topToBottomLayers(getMap()).filter(layer => eligible.has(layer));
            },
            commit: order => applyOverlayOrder(getMap(), eligibleOverlays(getUploadedLayers()), order)
        });
    }
    return body;
}

function syncLayerListOrder() {
    if (isOverlayOrderUpdating(getMap())) return;
    const body = getLayerList()?.querySelector('.map-layer-list');
    if (!body || body.querySelector('.layer-drop-gap')) return;
    const cards = new Map(Array.from(body.children, card => [cardRecords.get(card)?.layer, card]));
    let cursor = body.firstElementChild;
    for (const layer of topToBottomLayers(getMap())) {
        const card = cards.get(layer);
        if (!card) continue;
        if (card === cursor) cursor = cursor.nextElementSibling;
        else {
            if (layerNameTooltipAnchor && card.contains(layerNameTooltipAnchor)) hideLayerNameTooltip();
            body.insertBefore(card, cursor);
        }
    }
}

function observeLayerOrder() {
    const group = getMap()?.getLayerGroup?.();
    if (group === observedLayerGroup) return;
    observedLayerGroup?.un('change', syncLayerListOrder);
    observedMap?.un('change:overlayorder', syncLayerListOrder);
    observedMap = getMap();
    observedLayerGroup = group;
    // Group change events include collection and child z-index changes.
    group?.on('change', syncLayerListOrder);
    // The map event fires once after all priorities have been assigned.
    getMap()?.on('change:overlayorder', syncLayerListOrder);
}

function collapseLayerItem(layerItem) {
    if (!layerItem) return;
    layerItem.classList.add('collapsed');
    const btn = layerItem.querySelector('.layer-expand-btn');
    if (btn) {
        btn.setAttribute('aria-expanded', 'false');
        btn.classList.remove('expanded');
    }
}

function collapseAllLayerItems(exceptItem = null) {
    document.querySelectorAll('.layer-item').forEach((item) => {
        if (item !== exceptItem) {
            collapseLayerItem(item);
        }
    });
}

function getLayerItemName(layerItem) {
    return layerItem?.querySelector('.layer-name')?.textContent?.trim() || '';
}

function getLayerActionsMenuMarkup(safeName, options = {}) {
    const itemsMarkup = LAYER_ACTIONS
        .map((action) => {
            const isZoomAction = action.id === 'zoom';
            const isDisabled = isZoomAction && options.zoomDisabled;
            const title = isDisabled && options.zoomDisabledReason
                ? ` title="${escapeHtml(options.zoomDisabledReason)}"`
                : '';

            const className = action.destructive ? ' layer-actions-item-danger' : '';
            return `<button type="button" class="layer-actions-item${className}" data-action="${action.id}" role="menuitem"${isDisabled ? ' disabled aria-disabled="true"' : ''}${title}>${action.label}</button>`;
        })
        .join('');

    return `
        <div class="layer-actions-menu" data-open="false">
            <button
                type="button"
                class="layer-actions-trigger"
                aria-haspopup="menu"
                aria-expanded="false"
                title="More Actions"
                aria-label="More Actions For ${safeName}"
            >&#8942;</button>
            <div class="layer-actions-dropdown" role="menu" aria-label="Layer Actions">
                ${itemsMarkup}
            </div>
        </div>
    `;
}

function closeLayerActionMenus({ except } = {}) {
    document.querySelectorAll('.layer-actions-menu[data-open="true"]').forEach((menu) => {
        if (menu === except) {
            return;
        }

        menu.setAttribute('data-open', 'false');
        const trigger = menu.querySelector('.layer-actions-trigger');
        if (trigger) {
            trigger.setAttribute('aria-expanded', 'false');
        }

        if (activeLayerActionsOverlay?.menu === menu) {
            unmountLayerActionsOverlay();
        }
    });
}

export function dismissLayerPanelOverlays() {
    closeLayerActionMenus();
    closeLayerRenamePopover();
    hideLayerNameTooltip();
    reorderCleanup?.cancel();
    document.querySelectorAll('.marker-type-dropdown[data-open="true"]').forEach(dropdown => {
        dropdown.dataset.open = 'false';
        dropdown.querySelector('.marker-type-current')?.setAttribute('aria-expanded', 'false');
    });
}

function zoomToLayerFromItem(layerItem) {
    const layerName = getLayerItemName(layerItem);
    const record = getLayerRecord(layerName);

    if (!canZoomToLayer(record)) {
        showToast('Zoom Unavailable', record?.zoomUnavailableReason || 'This layer does not have a zoomable extent yet.', 'warning');
        return;
    }

    fitLayerToView(record);
    notifySmartHelp('zoomLayer');
}

function closeLayerRenamePopover({ restoreFocus = false } = {}) {
    const activePopover = activeLayerRenamePopover;
    if (!activePopover) {
        return;
    }

    const {
        popover,
        onDocumentPointerDown,
        onWindowKeyDown,
        onReposition,
        trigger
    } = activePopover;

    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
    window.removeEventListener('keydown', onWindowKeyDown, true);
    window.removeEventListener('resize', onReposition, true);
    window.visualViewport?.removeEventListener('resize', onReposition);
    window.visualViewport?.removeEventListener('scroll', onReposition);
    document.removeEventListener('scroll', onReposition, true);
    popover.remove();

    if (restoreFocus && trigger instanceof HTMLElement) {
        trigger.focus();
    }

    activeLayerRenamePopover = null;
    notifySmartHelp('popup', null);
}

function applyLayerRename(layerItem, previousName, nextName) {
    const record = getLayerRecord(previousName);
    if (!record) {
        showToast('Rename Failed', 'Could not find that layer.', 'error');
        return false;
    }

    if (getLayerRecord(nextName)) {
        showToast('Name In Use', `A layer named "${nextName}" already exists.`, 'warning');
        return false;
    }

    const renamed = renameLayerRecord(previousName, nextName);
    if (!renamed) {
        showToast('Rename Failed', 'Could not rename that layer.', 'error');
        return false;
    }

    if (typeof record.displayName === 'string' || record.isWMS) {
        record.displayName = nextName;
    }
    if (record.isRaster) record.layer.set('name', nextName);

    const safeName = escapeHtml(nextName);
    layerItem.setAttribute('data-layer-name', safeName);
    layerItem.querySelector('.layer-drag-handle')?.setAttribute('aria-label', `Reorder layer: ${nextName}`);

    const nameWrap = layerItem.querySelector('.layer-name-wrap');
    if (nameWrap) {
        nameWrap.setAttribute('data-tooltip', nextName);
    }

    const nameEl = layerItem.querySelector('.layer-name');
    if (nameEl) {
        nameEl.textContent = nextName;
        nameEl.setAttribute('aria-label', `Layer name: ${nextName}`);
    }

    selectLayer(layerItem);
    return true;
}

function renameLayerFromItem(layerItem) {
    const previousName = getLayerItemName(layerItem);
    const record = getLayerRecord(previousName);
    if (!record) {
        showToast('Rename Failed', 'Could not find that layer.', 'error');
        return;
    }

    closeLayerRenamePopover();

    const trigger = layerItem.querySelector('.layer-actions-trigger');
    if (!(trigger instanceof HTMLElement)) {
        return;
    }

    const popover = document.createElement('div');
    popover.className = 'layer-rename-popover';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-modal', 'false');
    popover.setAttribute('aria-label', `Rename layer ${previousName}`);
    popover.innerHTML = `
        <div class="layer-rename-title">Rename layer</div>
        <div class="layer-rename-field">
            <input
                type="text"
                class="layer-rename-input"
                value="${escapeHtml(previousName)}"
                maxlength="120"
                aria-label="Layer name"
            />
        </div>
        <div class="layer-rename-actions">
            <button type="button" class="btn btn-secondary layer-rename-cancel">Cancel</button>
            <button type="button" class="btn btn-primary layer-rename-save">Save</button>
        </div>
    `;

    mountFloatingElement(trigger, popover, 'grid');
    notifySmartHelp('popup', 'rename');

    const input = popover.querySelector('.layer-rename-input');
    const cancelButton = popover.querySelector('.layer-rename-cancel');
    const saveButton = popover.querySelector('.layer-rename-save');

    const cancelRename = ({ restoreFocus = false } = {}) => {
        closeLayerRenamePopover({ restoreFocus });
    };

    const commitRename = () => {
        const nextName = input.value.trim();
        if (!nextName || nextName === previousName) {
            cancelRename({ restoreFocus: true });
            return;
        }

        if (applyLayerRename(layerItem, previousName, nextName)) {
            closeLayerRenamePopover();
        }
    };

    const onDocumentPointerDown = (event) => {
        if (!popover.contains(event.target)) {
            cancelRename();
        }
    };

    const onWindowKeyDown = (event) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            cancelRename({ restoreFocus: true });
            return;
        }

        if (event.key === 'Enter' && event.target === input) {
            event.preventDefault();
            commitRename();
        }
    };

    activeLayerRenamePopover = {
        popover,
        onDocumentPointerDown,
        onWindowKeyDown,
        onReposition: () => positionFloatingElement(trigger, popover),
        trigger
    };

    document.addEventListener('pointerdown', onDocumentPointerDown, true);
    window.addEventListener('keydown', onWindowKeyDown, true);
    window.addEventListener('resize', activeLayerRenamePopover.onReposition, true);
    if (trigger.closest('.is-drawer-open')) {
        window.visualViewport?.addEventListener('resize', activeLayerRenamePopover.onReposition);
        window.visualViewport?.addEventListener('scroll', activeLayerRenamePopover.onReposition);
    }
    document.addEventListener('scroll', activeLayerRenamePopover.onReposition, true);

    cancelButton.addEventListener('click', () => cancelRename({ restoreFocus: true }));
    saveButton.addEventListener('click', commitRename);
    popover.addEventListener('pointerdown', (event) => event.stopPropagation());

    requestAnimationFrame(() => {
        input.focus();
        input.select();
    });
}

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getSvgGallery(record) {
    if (!record) {
        return [];
    }
    if (Array.isArray(record.svgMarkerGallery)) {
        return record.svgMarkerGallery;
    }
    if (record.svgMarkerDataUrl) {
        return [{
            id: 'uploaded-svg-1',
            name: 'Uploaded SVG',
            dataUrl: record.svgMarkerDataUrl
        }];
    }
    return [];
}

function getActiveSvgMarker(record) {
    const gallery = getSvgGallery(record);
    if (gallery.length === 0) {
        return null;
    }

    let index = Number.isInteger(record.activeSvgMarkerIndex) ? record.activeSvgMarkerIndex : 0;
    if (index < 0 || index >= gallery.length) {
        index = 0;
    }
    record.activeSvgMarkerIndex = index;
    return gallery[index];
}

function syncSvgMarkerState(record) {
    if (!record) {
        return;
    }

    const active = getActiveSvgMarker(record);
    record.svgMarkerDataUrl = active ? active.dataUrl : null;
    if (active) {
        record.markerPresetType = null;
    }
}

function createSvgMarkerId(fileName) {
    return `${fileName}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function renderSvgMarkerGallery(record, layerItem) {
    if (!layerItem) {
        return;
    }

    const galleryContainer = layerItem.querySelector('.svg-marker-gallery');
    const statusEl = layerItem.querySelector('.svg-marker-upload-status');
    const gallery = getSvgGallery(record);
    const activeIndex = Number.isInteger(record.activeSvgMarkerIndex) ? record.activeSvgMarkerIndex : 0;
    const isSvgActive = Boolean(record.svgMarkerDataUrl && !record.markerPresetType);

    if (statusEl) {
        statusEl.textContent = gallery.length > 0 ? `${gallery.length} Uploaded` : 'None';
    }

    if (!galleryContainer) {
        return;
    }

    if (gallery.length === 0) {
        galleryContainer.innerHTML = `<div class="svg-marker-gallery-empty">No Uploaded SVGs</div>`;
        return;
    }

    galleryContainer.innerHTML = gallery.map((item, index) => {
        const label = escapeHtml(item.name);
        const activeClass = isSvgActive && index === activeIndex ? ' active' : '';
        return `
            <button type="button" class="svg-marker-thumbnail${activeClass}" data-svg-index="${index}" title="Select SVG" aria-label="Select ${label}">
                <img src="${item.dataUrl}" alt="${label}" />
                <span class="svg-marker-delete" role="button" aria-label="Delete ${label}" title="Delete SVG">×</span>
            </button>
        `;
    }).join('');

    galleryContainer.querySelectorAll('.svg-marker-thumbnail').forEach((thumb) => {
        const deleteButton = thumb.querySelector('.svg-marker-delete');
        if (deleteButton) {
            deleteButton.addEventListener('pointerdown', (event) => event.stopPropagation());
            deleteButton.addEventListener('click', async (event) => {
                event.stopPropagation();
                const index = Number(thumb.getAttribute('data-svg-index'));
                const record = getLayerRecord(layerItem.querySelector('.layer-name').textContent);
                if (!record || !Number.isFinite(index)) {
                    return;
                }
                const markerName = getSvgGallery(record)[index]?.name || 'this SVG';
                if (!await confirmDestructiveAction({
                    title: 'Delete SVG?',
                    message: `Delete "${markerName}"?`,
                    confirmLabel: 'Delete'
                })) {
                    return;
                }
                record.activeSvgMarkerIndex = index;
                removeActiveSvgMarker(record, layerItem);
            });
        }

        thumb.addEventListener('pointerdown', (event) => event.stopPropagation());
        thumb.addEventListener('click', (event) => {
            event.stopPropagation();
            const index = Number(thumb.getAttribute('data-svg-index'));
            const record = getLayerRecord(layerItem.querySelector('.layer-name').textContent);
            if (!record || !Number.isFinite(index)) {
                return;
            }
            setActiveSvgMarker(record, index, layerItem);
        });
    });
}

function setActiveSvgMarker(record, index, layerItem) {
    const gallery = getSvgGallery(record);
    if (gallery.length === 0 || index < 0 || index >= gallery.length) {
        return;
    }

    record.activeSvgMarkerIndex = index;
    syncSvgMarkerState(record);
    syncMarkerTypeWidgets(record, layerItem);
    updateSvgMarkerPreview(layerItem, record.svgMarkerDataUrl);
    renderSvgMarkerGallery(record, layerItem);
    updateManagedLayerStyle(layerItem.querySelector('.layer-name').textContent);
}

function removeActiveSvgMarker(record, layerItem) {
    const gallery = getSvgGallery(record).slice();
    if (gallery.length === 0) {
        return;
    }

    const indexToRemove = Number.isInteger(record.activeSvgMarkerIndex) ? record.activeSvgMarkerIndex : 0;
    gallery.splice(indexToRemove, 1);
    record.svgMarkerGallery = gallery;
    record.activeSvgMarkerIndex = Math.min(indexToRemove, gallery.length - 1);
    if (gallery.length === 0) {
        record.svgMarkerDataUrl = null;
        record.activeSvgMarkerIndex = 0;
    } else {
        syncSvgMarkerState(record);
    }

    if (layerItem) {
        syncMarkerTypeWidgets(record, layerItem);
        updateSvgMarkerPreview(layerItem, record.svgMarkerDataUrl);
        renderSvgMarkerGallery(record, layerItem);
        updateManagedLayerStyle(layerItem.querySelector('.layer-name').textContent);
    }
}

function ensureLayerNameTooltip() {
    if (layerNameTooltipElement || typeof document === 'undefined') {
        return layerNameTooltipElement;
    }

    layerNameTooltipElement = document.createElement('div');
    layerNameTooltipElement.className = 'layer-name-tooltip';
    layerNameTooltipElement.id = 'layer-name-tooltip';
    layerNameTooltipElement.setAttribute('role', 'tooltip');
    layerNameTooltipElement.setAttribute('aria-hidden', 'true');
    document.body.appendChild(layerNameTooltipElement);

    if (!layerNameTooltipListenersBound) {
        const hideTooltip = () => hideLayerNameTooltip();
        window.addEventListener('scroll', hideTooltip, true);
        window.addEventListener('resize', hideTooltip);
        layerNameTooltipListenersBound = true;
    }

    return layerNameTooltipElement;
}

function positionLayerNameTooltip(anchorElement, tooltipElement) {
    if (!anchorElement || !tooltipElement) {
        return;
    }

    const rect = anchorElement.getBoundingClientRect();
    const spacing = 10;
    const viewportPadding = 12;
    const tooltipRect = tooltipElement.getBoundingClientRect();
    const maxLeft = window.innerWidth - tooltipRect.width - viewportPadding;
    const centeredLeft = rect.left + ((rect.width - tooltipRect.width) / 2);
    const left = Math.min(Math.max(centeredLeft, viewportPadding), Math.max(viewportPadding, maxLeft));

    let top = rect.bottom + spacing;
    if (top + tooltipRect.height > window.innerHeight - viewportPadding) {
        top = rect.top - tooltipRect.height - spacing;
    }
    if (top < viewportPadding) {
        top = viewportPadding;
    }

    tooltipElement.style.left = `${left}px`;
    tooltipElement.style.top = `${top}px`;
}

function showLayerNameTooltip(nameElement) {
    const tooltipElement = ensureLayerNameTooltip();
    if (!tooltipElement || !isLayerNameTruncated(nameElement)) {
        hideLayerNameTooltip();
        return;
    }

    if (layerNameTooltipAnchor && layerNameTooltipAnchor !== nameElement) {
        layerNameTooltipAnchor.removeAttribute('aria-describedby');
    }
    layerNameTooltipAnchor = nameElement;
    tooltipElement.textContent = nameElement.textContent;
    tooltipElement.setAttribute('aria-hidden', 'false');
    nameElement.setAttribute('aria-describedby', tooltipElement.id);
    tooltipElement.classList.add('visible');
    positionLayerNameTooltip(nameElement, tooltipElement);
}

function hideLayerNameTooltip() {
    if (!layerNameTooltipElement) {
        return;
    }

    layerNameTooltipElement.classList.remove('visible');
    layerNameTooltipElement.setAttribute('aria-hidden', 'true');
    layerNameTooltipAnchor?.removeAttribute('aria-describedby');
    layerNameTooltipAnchor = null;
}

function attachLayerNameTooltip(layerItem) {
    const nameElement = layerItem?.querySelector('.layer-name');
    if (!nameElement) {
        return;
    }

    const showTooltip = () => showLayerNameTooltip(nameElement);
    const hideTooltip = () => {
        if (layerNameTooltipAnchor === nameElement) hideLayerNameTooltip();
    };
    const updateTooltip = () => {
        if (layerNameTooltipAnchor === nameElement && layerNameTooltipElement?.classList.contains('visible')) {
            showLayerNameTooltip(nameElement);
        }
    };

    nameElement.addEventListener('mouseenter', showTooltip);
    nameElement.addEventListener('focus', showTooltip);
    nameElement.addEventListener('mousemove', updateTooltip);
    nameElement.addEventListener('mouseleave', hideTooltip);
    nameElement.addEventListener('blur', hideTooltip);
}

export function addLayerItem(name, color, featureCount, options = {}) {
    const layerList = document.getElementById('layerList');
    const record = getLayerRecord(name);
    const existing = Array.from(layerList.querySelectorAll('.layer-item'))
        .find(item => record && cardRecords.get(item) === record);
    if (existing) return existing;
    if (layerList.querySelector('.empty-state')) {
        layerList.innerHTML = '';
    }

    bindVectorColorPickers(layerList, {
        getColor: (trigger) => {
            const record = getLayerRecord(getLayerItemName(trigger.closest('.layer-item')));
            if (trigger.dataset.vectorColor === 'polygonCategory') return trigger.value;
            return record?.[trigger.dataset.vectorColor] || record?.color || trigger.value;
        },
        onChange: (trigger) => {
            const key = trigger.dataset.vectorColor;
            if (key === 'polygonCategory') {
                const name = getLayerItemName(trigger.closest('.layer-item'));
                const record = getLayerRecord(name);
                if (record && setPolygonCategoryColor(record, trigger.dataset.categoryId, trigger.value)) updateManagedLayerStyle(name);
            }
            else if (key === 'polygonFillColor') updatePolygonFillColor(trigger);
            else if (key === 'polygonStrokeColor') updatePolygonStrokeColor(trigger);
            else if (key === 'markerStrokeColor') updateMarkerStrokeColor(trigger, getLayerItemName(trigger.closest('.layer-item')));
            else updateLayerColor(trigger);
        }
    });

    color = record?.color || color;
    const isWms = Boolean(record?.isWMS) || Boolean(options.isWMS);
    const isPointLayer = Boolean(record?.isPointLayer);
    const isLineLayer = Boolean(record?.isLineLayer);
    const isPolygonLayer = Boolean(record?.isPolygonLayer);
    const sourceType = layerSourceType(record, options);
    const opacityValue = Math.round((record?.opacity ?? 1) * 100);
    const canZoom = canZoomToLayer(record);
    const zoomDisabledReason = record?.zoomUnavailableReason || 'This layer does not have a zoomable extent yet.';
    const pointSizeValue = Math.round(record?.pointSize ?? DEFAULT_POINT_SIZE);
    const svgMarkerDataUrl = record?.svgMarkerDataUrl || '';
    const markerPresetType = record?.markerPresetType || null;
    const markerStrokeColor = record?.markerStrokeColor || color;
    const markerStrokeWidth = Math.round(record?.markerStrokeWidth ?? 1);
    const markerStrokeEnabled = Boolean(record?.markerStrokeEnabled);
    const lineStrokeWidthValue = Math.round(record?.lineStrokeWidth ?? DEFAULT_LINE_STROKE_WIDTH);
    const polygonFillColor = record?.polygonFillColor || color;
    const polygonStrokeColor = record?.polygonStrokeColor || color;
    const polygonStrokeWidthValue = Math.round(record?.polygonStrokeWidth ?? DEFAULT_POLYGON_STROKE_WIDTH);
    const rasterLabel = record?.sourceFormat === 'remote-cog' ? 'Remote COG' : 'GeoTIFF';
    const statsText = record?.isRaster ? `${rasterLabel} · ${record.sourceCrs}` : layerSubtitle(sourceType, featureCount);
    const statsTitle = record?.isRaster && record.sourceFileName ? `${statsText} · ${record.sourceFileName}` : statsText;

    // Build controls strictly by geometry type. WMS only gets opacity.
    let colorControl = '';
    let polygonStyleControls = '';
    let lineWidthControl = '';
    let pointSizeControl = '';
    let pointStrokeControls = '';
    let opacityLabel = 'Opacity';

    if (isWms || record?.isRaster) {
        // Raster and WMS layers use the shared opacity control below.
    } else if (isPointLayer) {
        colorControl = `
            <div class="control-row">
                <label>
                    <span>Point Color</span>
                    ${colorSwatchMarkup('color', 'Point Color', color, 'color-picker')}
                </label>
            </div>
        `;
        pointSizeControl = `
            <div class="control-row control-row-stack point-size-row">
                <div class="transparency-header">
                    <span class="control-label">Point Size</span>
                    <span class="point-size-value">${pointSizeValue}px</span>
                </div>
                <div class="transparency-control">
                    <input
                        type="range"
                        class="point-size-slider"
                        min="2"
                        max="18"
                        step="1"
                        value="${pointSizeValue}"
                        title="Point Size"
                        aria-label="Point Size"
                    >
                </div>
            </div>
                <div class="control-row control-row-stack marker-style-row">
                <div class="marker-style-header">
                </div>

                <div class="control-row">
                    <label style="display:flex;align-items:center;gap:8px;width:100%;">
                        <span>Marker Type</span>
                        <!-- Native select retained for logic, visually replaced by custom icon dropdown -->
                        <select class="marker-type-select" aria-hidden="true" style="position:absolute;opacity:0;pointer-events:none;">
                            <option value="circle" ${markerPresetType === 'circle' || (!markerPresetType && !svgMarkerDataUrl) ? 'selected' : ''}>Default Circle</option>
                            <option value="square" ${markerPresetType === 'square' ? 'selected' : ''}>Square</option>
                            <option value="star" ${markerPresetType === 'star' ? 'selected' : ''}>Star</option>
                            <option value="triangle" ${markerPresetType === 'triangle' ? 'selected' : ''}>Triangle</option>
                            <option value="diamond" ${markerPresetType === 'diamond' ? 'selected' : ''}>Diamond</option>
                            <option value="custom" ${svgMarkerDataUrl ? 'selected' : ''}>Custom SVG</option>
                        </select>

                        <div class="marker-type-dropdown" data-selected="${markerPresetType || (svgMarkerDataUrl ? 'custom' : 'circle')}">
                            <button type="button" class="marker-type-current" aria-haspopup="listbox" aria-expanded="false" title="Marker Type" aria-label="Marker Type">
                                <!-- current icon preview inserted by JS on init; fallback: simple circle -->
                                <span class="marker-type-icon marker-type-icon-circle" aria-hidden="true"></span>
                                <i class="fas fa-caret-down" style="margin-left:8px;color:var(--gray-400);"></i>
                            </button>
                            <div class="marker-type-options" role="listbox" tabindex="-1">
                                <button type="button" class="marker-type-option" data-value="circle" role="option" aria-label="Circle"><span class="marker-type-icon marker-type-icon-circle" aria-hidden="true"></span></button>
                                <button type="button" class="marker-type-option" data-value="square" role="option" aria-label="Square"><span class="marker-type-icon marker-type-icon-square" aria-hidden="true"></span></button>
                                <button type="button" class="marker-type-option" data-value="star" role="option" aria-label="Star"><span class="marker-type-icon marker-type-icon-star" aria-hidden="true"></span></button>
                                <button type="button" class="marker-type-option" data-value="triangle" role="option" aria-label="Triangle"><span class="marker-type-icon marker-type-icon-triangle" aria-hidden="true"></span></button>
                                <button type="button" class="marker-type-option" data-value="diamond" role="option" aria-label="Diamond"><span class="marker-type-icon marker-type-icon-diamond" aria-hidden="true"></span></button>
                            </div>
                        </div>
                    </label>
                </div>

                <div class="marker-svg-section">
                    <div class="marker-svg-header">
                        <span class="marker-svg-label">Custom SVG</span>
                        <span class="svg-marker-upload-status">${svgMarkerDataUrl ? 'Uploaded' : 'None'}</span>
                    </div>
                    <div class="marker-control-row">
                        <button type="button" class="svg-marker-upload-button btn-secondary">Upload SVG</button>
                        <input type="file" class="svg-marker-input" accept=".svg" multiple />
                    </div>
                    <div class="svg-marker-gallery"></div>
                </div>

            </div>
        `;
        pointStrokeControls = `
            <div class="marker-stroke-section">
                <div class="control-row polygon-stroke-toggle-row marker-stroke-toggle-row"><label><span>Show Stroke</span><input type="checkbox" class="marker-stroke-enabled" aria-label="Show Stroke" ${markerStrokeEnabled ? 'checked' : ''}></label></div>
                <div class="marker-stroke-controls">
                    <div class="control-row">
                        <label>
                            <span>Stroke Color</span>
                            ${colorSwatchMarkup('markerStrokeColor', 'Stroke Color', markerStrokeColor, 'color-picker polygon-stroke-picker')}
                        </label>
                    </div>
                    <div class="control-row control-row-stack polygon-width-row marker-stroke-width-row">
                        <div class="transparency-header">
                            <span class="control-label">Stroke Width</span>
                            <span class="polygon-width-value marker-stroke-width-value">${markerStrokeWidth}px</span>
                        </div>
                        <div class="transparency-control">
                            <input type="range" class="polygon-width-slider marker-stroke-width-slider" min="0" max="4" step="1" value="${markerStrokeWidth}" title="Stroke Width" aria-label="Stroke Width">
                        </div>
                    </div>
                </div>
            </div>
        `;
        opacityLabel = 'Point Opacity';
    } else if (isLineLayer) {
        colorControl = `
            <div class="control-row">
                <label>
                    <span>Line Color</span>
                    ${colorSwatchMarkup('color', 'Line Color', color, 'color-picker')}
                </label>
            </div>
        `;
        lineWidthControl = `
            <div class="control-row control-row-stack line-width-row">
                <div class="transparency-header">
                    <span class="control-label">Line Width</span>
                    <span class="line-width-value">${lineStrokeWidthValue}px</span>
                </div>
                <div class="transparency-control">
                    <input
                        type="range"
                        class="line-width-slider"
                        min="1"
                        max="12"
                        step="1"
                        value="${lineStrokeWidthValue}"
                        title="Line Width"
                        aria-label="Line Width"
                    >
                </div>
            </div>
        `;
        opacityLabel = 'Line Opacity';
    } else if (isPolygonLayer) {
        polygonStyleControls = `${polygonModeMarkup}
            <div class="control-row">
                <label>
                    <span>Fill Color</span>
                    ${colorSwatchMarkup('polygonFillColor', 'Fill Color', polygonFillColor, 'color-picker polygon-fill-picker')}
                </label>
            </div>
            <div class="control-row polygon-stroke-toggle-row"><label><span>Show Stroke</span><input type="checkbox" class="polygon-stroke-enabled" aria-label="Show Stroke" checked></label></div>
            <div class="control-row">
                <label>
                    <span>Stroke Color</span>
                    ${colorSwatchMarkup('polygonStrokeColor', 'Stroke Color', polygonStrokeColor, 'color-picker polygon-stroke-picker')}
                </label>
            </div>
            <div class="control-row control-row-stack polygon-width-row">
                <div class="transparency-header">
                    <span class="control-label">Stroke Width</span>
                    <span class="polygon-width-value">${polygonStrokeWidthValue}px</span>
                </div>
                <div class="transparency-control">
                    <input
                        type="range"
                        class="polygon-width-slider"
                        min="0"
                        max="12"
                        step="1"
                        value="${polygonStrokeWidthValue}"
                        title="Stroke Width"
                        aria-label="Stroke Width"
                    >
                </div>
            </div>
        `;
        opacityLabel = 'Opacity';
    } else {
        // Unknown or mixed geometry types: only allow opacity to avoid cross-geometry controls
        opacityLabel = 'Opacity';
    }

    const isVisible = options.visible ?? record?.layer?.getVisible?.() ?? true;
    const safeName = escapeHtml(name);
    const layerHTML = `
        <div class="layer-item collapsed" data-layer-name="${safeName}">
            <div class="layer-item-header" role="button" tabindex="0">
                        <input type="checkbox" class="layer-toggle" ${isVisible ? 'checked' : ''} title="Toggle Layer Visibility">
                <div class="layer-header-main">
                    <div class="layer-info-short">
                        <div class="layer-name-wrap" data-tooltip="${safeName}">
                            <div class="layer-name" tabindex="0" aria-label="Layer name: ${safeName}">${safeName}</div>
                        </div>
                    </div>
                    <div class="layer-header-actions">
                        <button type="button" class="layer-expand-btn" aria-expanded="false" title="Layer Controls"><i class="fas fa-chevron-down" aria-hidden="true"></i></button>
                        ${getLayerActionsMenuMarkup(safeName, {
        zoomDisabled: !canZoom,
        zoomDisabledReason
    })}
                    </div>
                    <div class="layer-metadata"><div class="layer-stats" title="${escapeHtml(statsTitle)}">${escapeHtml(statsText)}</div>
                    ${sourceType === 'Annotation' || sourceType === 'Other' ? '' : `<span class="layer-drag-handle" draggable="true" aria-hidden="true" title="Drag to reorder"><span aria-hidden="true">⠿</span></span>`}</div>
                </div>
            </div>
            <div class="layer-controls-wrapper">
                <div class="layer-controls ${isPolygonLayer ? 'polygon-layer-controls' : ''}">
                    ${(isPointLayer || isLineLayer) ? `${vectorSldMarkup}<fieldset class="vector-manual-controls" aria-label="Manual symbol settings">` : ''}
                    ${colorControl}
                    ${polygonStyleControls}
                    ${lineWidthControl}
                    ${pointStrokeControls}
                    ${pointSizeControl}
                    ${(isPointLayer || isLineLayer) ? '</fieldset>' : ''}
                    <div class="control-row control-row-stack">
                        <div class="transparency-header">
                            <span class="control-label">${opacityLabel}</span>
                            <span class="transparency-value">${opacityValue}%</span>
                        </div>
                        <div class="transparency-control">
                            <input
                                type="range"
                                class="transparency-slider"
                                min="0"
                                max="100"
                                value="${opacityValue}"
                                title="${opacityLabel}"
                                aria-label="${opacityLabel}"
                            >
                        </div>
                    </div>
                    ${isPolygonLayer ? polygonLegendMarkup : (isPointLayer || isLineLayer) ? vectorLegendMarkup : ''}
                    <div class="control-row control-row-action">
                        <button class="layer-action-btn danger layer-action-btn-full" onclick="removeLayer(event)" title="Remove Layer"><i class="fas fa-trash"></i> Remove</button>
                    </div>
                </div>
            </div>
        </div>
    `;

    // Create element from HTML so we can set data attributes and insert at correct position
    const tmp = document.createElement('div');
    tmp.innerHTML = layerHTML.trim();
    const newItem = tmp.firstElementChild;
    if (isPolygonLayer) bindPolygonControls(newItem, record);
    if (isPointLayer || isLineLayer) bindVectorSldControls(newItem, record);
    if (isPointLayer || isLineLayer) syncVectorLegend(newItem, name);
    cardRecords.set(newItem, record);
    newItem.dataset.sourceType = sourceType;
    ensureLayerArea(sourceType === 'Annotation' || sourceType === 'Other').appendChild(newItem);
    observeLayerOrder();
    syncLayerListOrder();
    attachLayerNameTooltip(newItem);
    newItem.querySelector('.layer-drag-handle')?.addEventListener('click', event => event.stopPropagation());

    // Initialize collapsed state and header/expand behavior (compact by default)
    const header = newItem.querySelector('.layer-item-header');
    const expandBtn = newItem.querySelector('.layer-expand-btn');
    if (newItem && header && expandBtn) {
        // Ensure collapsed by default
        newItem.classList.add('collapsed');
        expandBtn.setAttribute('aria-expanded', 'false');

        const toggleExpansion = (ev) => {
            ev && ev.stopPropagation();
            const isExpanded = !newItem.classList.contains('collapsed');
            if (isExpanded) {
                collapseLayerItem(newItem);
            } else {
                newItem.classList.remove('collapsed');
                expandBtn.setAttribute('aria-expanded', 'true');
                expandBtn.classList.add('expanded');
            }
        };

        header.addEventListener('click', (ev) => {
            ev.stopPropagation();
            selectLayer(newItem);
        });

        header.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                selectLayer(newItem);
            }
        });

        expandBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            toggleExpansion(ev);
        });
    }
    const checkbox = newItem.querySelector('.layer-toggle');
    const opacitySlider = newItem.querySelector('.transparency-slider');
    const pointSizeSlider = newItem.querySelector('.point-size-slider');
    const lineWidthSlider = newItem.querySelector('.line-width-slider');
    const polygonWidthSlider = newItem.querySelector('.polygon-width-slider');
    const svgMarkerInput = newItem.querySelector('.svg-marker-input');
    const svgMarkerUploadButton = newItem.querySelector('.svg-marker-upload-button');
    const markerPresetButtons = newItem.querySelectorAll('.marker-preset-btn');
    const markerStrokeEnabledCheckbox = newItem.querySelector('.marker-stroke-enabled');
    const markerStrokeWidthSlider = newItem.querySelector('.marker-stroke-width-slider');
    const layerActionsMenu = newItem.querySelector('.layer-actions-menu');
    const layerActionsTrigger = newItem.querySelector('.layer-actions-trigger');
    const layerActionsItems = newItem.querySelectorAll('.layer-actions-item');

    checkbox.addEventListener('pointerdown', (event) => event.stopPropagation());
    checkbox.addEventListener('click', (event) => event.stopPropagation());
    checkbox.addEventListener('change', (event) => {
        event.stopPropagation();
        const record = cardRecords.get(newItem);
        if (record?.isRaster && event.target.checked && !canShowRasterLayer()) {
            event.target.checked = false;
            showToast('GeoTIFF Visibility Limit', rasterVisibilityLimitMessage(getGeoTiffPolicy()), 'warning');
            return;
        }
        if (record?.layer) {
            record.layer.setVisible(event.target.checked);
        }
    });

    if (opacitySlider) {
        const commitOpacity = () => commitLayerOpacityValue(opacitySlider);

        opacitySlider.addEventListener('pointerdown', (event) => event.stopPropagation());
        opacitySlider.addEventListener('click', (event) => event.stopPropagation());
        opacitySlider.addEventListener('input', () => updateLayerOpacityValue(opacitySlider));
        opacitySlider.addEventListener('change', commitOpacity);
    }

    if (pointSizeSlider) {
        pointSizeSlider.addEventListener('pointerdown', (event) => event.stopPropagation());
        pointSizeSlider.addEventListener('click', (event) => event.stopPropagation());
        pointSizeSlider.addEventListener('input', () => updatePointSize(pointSizeSlider));
        pointSizeSlider.addEventListener('change', () => updatePointSize(pointSizeSlider));
    }

    if (svgMarkerUploadButton) {
        svgMarkerUploadButton.addEventListener('pointerdown', (event) => event.stopPropagation());
        svgMarkerUploadButton.addEventListener('click', (event) => {
            event.stopPropagation();
            if (svgMarkerInput) {
                svgMarkerInput.click();
            }
        });
    }

    if (svgMarkerInput) {
        svgMarkerInput.addEventListener('pointerdown', (event) => event.stopPropagation());
        svgMarkerInput.addEventListener('click', (event) => event.stopPropagation());
        svgMarkerInput.addEventListener('change', (event) => handleSvgMarkerUpload(event, name));
    }

    

    // Marker type select (native select kept for logic) + custom icon dropdown
    const markerTypeSelect = newItem.querySelector('.marker-type-select');
    const markerTypeDropdown = newItem.querySelector('.marker-type-dropdown');
    const markerTypeCurrent = newItem.querySelector('.marker-type-current');
    const markerTypeOptions = newItem.querySelectorAll('.marker-type-option');
    // Initialize custom dropdown visuals to match current record state
    if (markerTypeDropdown) {
        const initialSel = markerPresetType || (svgMarkerDataUrl ? 'custom' : 'circle');
        markerTypeDropdown.setAttribute('data-selected', initialSel);
        markerTypeOptions.forEach((opt) => opt.classList.toggle('active', opt.getAttribute('data-value') === markerPresetType));
        if (markerTypeCurrent) {
            markerTypeCurrent.querySelectorAll('.marker-type-icon').forEach((el) => el.className = 'marker-type-icon marker-type-icon-' + (markerPresetType || (svgMarkerDataUrl ? 'custom' : 'circle')));
        }
    }
    if (markerTypeSelect) {
        markerTypeSelect.addEventListener('pointerdown', (event) => event.stopPropagation());
        markerTypeSelect.addEventListener('click', (event) => event.stopPropagation());
        markerTypeSelect.addEventListener('change', (event) => {
            event.stopPropagation();
            const selected = markerTypeSelect.value;
            const record = getLayerRecord(name);
            if (!record || !record.isPointLayer) return;

            // Selecting a preset or custom icon updates the marker mode independently of uploaded SVG state.
            if (selected === 'custom') {
                record.markerPresetType = null;
            } else {
                record.markerPresetType = selected === 'circle' ? 'circle' : selected;
            }

            syncMarkerTypeWidgets(record, newItem);
            renderSvgMarkerGallery(record, newItem);
            updateSvgMarkerPreview(newItem, record.svgMarkerDataUrl);
            updateManagedLayerStyle(name);
        });
    }

    // Wire up custom dropdown UI to set the native select value (keeps logic untouched)
    if (markerTypeOptions && markerTypeOptions.length > 0) {
        markerTypeOptions.forEach((opt) => {
            opt.addEventListener('pointerdown', (ev) => ev.stopPropagation());
            opt.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const val = opt.getAttribute('data-value');
                if (markerTypeSelect) {
                    markerTypeSelect.value = val;
                    markerTypeSelect.dispatchEvent(new Event('change', { bubbles: true }));
                }

                // close the dropdown after selection
                const dd = opt.closest('.marker-type-dropdown');
                if (dd) {
                    dd.setAttribute('data-open', 'false');
                    const cur = dd.querySelector('.marker-type-current');
                    if (cur) cur.setAttribute('aria-expanded', 'false');
                }
            });
        });

        if (markerTypeCurrent) {
            markerTypeCurrent.addEventListener('pointerdown', (ev) => ev.stopPropagation());
            markerTypeCurrent.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const expanded = markerTypeDropdown.getAttribute('data-open') === 'true';
                markerTypeDropdown.setAttribute('data-open', expanded ? 'false' : 'true');
                markerTypeCurrent.setAttribute('aria-expanded', String(!expanded));
            });
        }
    
        // Close dropdown when clicking elsewhere (single global listener)
        if (!document._markerTypeDropdownCloseListenerAdded) {
            document.addEventListener('click', (ev) => {
                // Close any open dropdowns
                document.querySelectorAll('.marker-type-dropdown[data-open="true"]').forEach((dd) => {
                    if (!dd.contains(ev.target)) {
                        dd.setAttribute('data-open', 'false');
                        const cur = dd.querySelector('.marker-type-current');
                        if (cur) cur.setAttribute('aria-expanded', 'false');
                    }
                });
            });
            document._markerTypeDropdownCloseListenerAdded = true;
        }
    }

    if (layerActionsTrigger && layerActionsMenu) {
        layerActionsTrigger.addEventListener('pointerdown', (event) => event.stopPropagation());
        layerActionsTrigger.addEventListener('click', (event) => {
            event.stopPropagation();
            const isOpen = layerActionsMenu.getAttribute('data-open') === 'true';
            closeLayerActionMenus({ except: isOpen ? null : layerActionsMenu });
            layerActionsMenu.setAttribute('data-open', isOpen ? 'false' : 'true');
            layerActionsTrigger.setAttribute('aria-expanded', String(!isOpen));

            if (isOpen) {
                unmountLayerActionsOverlay();
            } else {
                syncLayerActionsOverlay(layerActionsMenu);
            }
        });
    }

    if (layerActionsItems.length > 0) {
        layerActionsItems.forEach((actionItem) => {
            actionItem.addEventListener('pointerdown', (event) => event.stopPropagation());
            actionItem.addEventListener('click', (event) => {
                event.stopPropagation();
                if (actionItem.disabled) {
                    return;
                }

                const action = actionItem.getAttribute('data-action');
                if (action === 'zoom') {
                    zoomToLayerFromItem(newItem);
                } else if (action === 'rename') {
                    renameLayerFromItem(newItem);
                } else if (action === 'remove') {
                    void removeLayer(event, newItem);
                }

                closeLayerActionMenus();
            });
        });
    }

    if (!document._layerActionMenuCloseListenerAdded) {
        document.addEventListener('click', (event) => {
            const openMenu = getLayerActionsMenuForTarget(event.target);
            closeLayerActionMenus({ except: openMenu });
        });
        document._layerActionMenuCloseListenerAdded = true;
    }
    // Note: per-thumbnail delete handles removal; global remove button removed to avoid duplicates

    renderSvgMarkerGallery(record, newItem);

    if (lineWidthSlider) {
        lineWidthSlider.addEventListener('pointerdown', (event) => event.stopPropagation());
        lineWidthSlider.addEventListener('click', (event) => event.stopPropagation());
        lineWidthSlider.addEventListener('input', () => updateLineStrokeWidth(lineWidthSlider));
        lineWidthSlider.addEventListener('change', () => updateLineStrokeWidth(lineWidthSlider));
    }

    if (polygonWidthSlider) {
        polygonWidthSlider.addEventListener('pointerdown', (event) => event.stopPropagation());
        polygonWidthSlider.addEventListener('click', (event) => event.stopPropagation());
        polygonWidthSlider.addEventListener('input', () => updatePolygonStrokeWidth(polygonWidthSlider));
        polygonWidthSlider.addEventListener('change', () => updatePolygonStrokeWidth(polygonWidthSlider));
    }

    // Marker preset buttons
    if (markerPresetButtons.length > 0) {
        markerPresetButtons.forEach((btn) => {
            btn.addEventListener('pointerdown', (event) => event.stopPropagation());
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const presetType = btn.getAttribute('data-preset');
                updateMarkerPreset(presetType, name, newItem);
            });
        });
    }

    // Marker stroke enabled toggle
    if (markerStrokeEnabledCheckbox) {
        markerStrokeEnabledCheckbox.addEventListener('pointerdown', (event) => event.stopPropagation());
        markerStrokeEnabledCheckbox.addEventListener('click', (event) => event.stopPropagation());
        markerStrokeEnabledCheckbox.addEventListener('change', () => updateMarkerStrokeEnabled(markerStrokeEnabledCheckbox, name, newItem));
    }

    // Marker stroke width slider
    if (markerStrokeWidthSlider) {
        markerStrokeWidthSlider.addEventListener('pointerdown', (event) => event.stopPropagation());
        markerStrokeWidthSlider.addEventListener('click', (event) => event.stopPropagation());
        markerStrokeWidthSlider.addEventListener('input', () => updateMarkerStrokeWidth(markerStrokeWidthSlider));
        markerStrokeWidthSlider.addEventListener('change', () => updateMarkerStrokeWidth(markerStrokeWidthSlider));
    }
    syncMarkerTypeWidgets(record, newItem);
    return newItem;
}

export function selectLayer(element) {
    // Only one layer should be active at a time, but expansion is independent.
    document.querySelectorAll('.layer-item').forEach((item) => {
        item.classList.toggle('active', item === element);
    });

    const layerName = element.querySelector('.layer-name').textContent;
    setCurrentLayerName(layerName);
    syncLabelAttributeControl();
}

export function updateLayerColor(colorPicker) {
    const newColor = colorPicker.value;
    const layerItem = colorPicker.closest('.layer-item');
    const layerName = layerItem.querySelector('.layer-name').textContent;
    const record = getLayerRecord(layerName);

    if (!record) {
        return;
    }

    // Only allow color updates for vector point or line layers (not WMS or polygons)
    if (record.isWMS || record.isPolygonLayer || !(record.isPointLayer || record.isLineLayer)) {
        return;
    }
    if (record.isPointLayer && record.svgMarkerDataUrl && !record.markerPresetType) {
        return;
    }

    record.color = newColor;
    updateManagedLayerStyle(layerName);
}

export function updatePolygonFillColor(colorPicker) {
    const newColor = colorPicker.value;
    const layerItem = colorPicker.closest('.layer-item');
    const layerName = layerItem.querySelector('.layer-name').textContent;
    const record = getLayerRecord(layerName);

    if (!record || record.isWMS || !record.isPolygonLayer) {
        return;
    }

    if (ensurePolygonSymbology(record).mode === 'categorized') return;
    record.color = newColor;
    record.polygonFillColor = newColor;
    updateManagedLayerStyle(layerName);
}

export function updatePolygonStrokeColor(colorPicker) {
    const newColor = colorPicker.value;
    const layerItem = colorPicker.closest('.layer-item');
    const layerName = layerItem.querySelector('.layer-name').textContent;
    const record = getLayerRecord(layerName);

    if (!record || record.isWMS || !record.isPolygonLayer) {
        return;
    }

    record.polygonStrokeColor = newColor;
    updateManagedLayerStyle(layerName);
}

export function updatePointSize(slider) {
    const pointSize = Number(slider.value);
    const layerItem = slider.closest('.layer-item');
    const layerName = layerItem.querySelector('.layer-name').textContent;
    const record = getLayerRecord(layerName);

    const valueEl = layerItem?.querySelector('.point-size-value');
    if (valueEl) {
        valueEl.textContent = `${pointSize}px`;
    }

    if (!record || record.isWMS || !record.isPointLayer || !Number.isFinite(pointSize)) {
        return;
    }

    record.pointSize = pointSize;
    updateManagedLayerStyle(layerName);
}

export function updateLineStrokeWidth(slider) {
    const strokeWidth = Number(slider.value);
    const layerItem = slider.closest('.layer-item');
    const layerName = layerItem.querySelector('.layer-name').textContent;
    const record = getLayerRecord(layerName);

    const valueEl = layerItem?.querySelector('.line-width-value');
    if (valueEl) {
        valueEl.textContent = `${strokeWidth}px`;
    }

    if (!record || record.isWMS || !record.isLineLayer || !Number.isFinite(strokeWidth)) {
        return;
    }

    record.lineStrokeWidth = strokeWidth;
    updateManagedLayerStyle(layerName);
}

export function updatePolygonStrokeWidth(slider) {
    const strokeWidth = Number(slider.value);
    const layerItem = slider.closest('.layer-item');
    const layerName = layerItem.querySelector('.layer-name').textContent;
    const record = getLayerRecord(layerName);

    const valueEl = layerItem?.querySelector('.polygon-width-value');
    if (valueEl) {
        valueEl.textContent = `${strokeWidth}px`;
    }

    if (!record || record.isWMS || !record.isPolygonLayer || !Number.isFinite(strokeWidth)) {
        return;
    }

    record.polygonStrokeWidth = strokeWidth;
    updateManagedLayerStyle(layerName);
}

function updateMarkerPreset(presetType, layerName, layerItem) {
    const record = getLayerRecord(layerName);

    if (!record || !record.isPointLayer) {
        return;
    }

    // Reset to default if "none" is selected
    if (presetType === 'none') {
        record.markerPresetType = null;
    } else {
        record.markerPresetType = presetType;
    }

    syncMarkerTypeWidgets(record, layerItem);
    renderSvgMarkerGallery(record, layerItem);

    // Update button states
    layerItem.querySelectorAll('.marker-preset-btn').forEach((btn) => {
        btn.classList.remove('active');
        const btnPreset = btn.getAttribute('data-preset');
        if ((presetType === 'none' && btnPreset === 'none') || (presetType === btnPreset)) {
            btn.classList.add('active');
        }
    });

    updateManagedLayerStyle(layerName);
}

function syncMarkerTypeWidgets(record, layerItem) {
    if (!record || !layerItem) {
        return;
    }

    const markerTypeSelect = layerItem.querySelector('.marker-type-select');
    const markerTypeDropdown = layerItem.querySelector('.marker-type-dropdown');
    const markerTypeCurrent = layerItem.querySelector('.marker-type-current');
    const markerTypeOptions = layerItem.querySelectorAll('.marker-type-option');
    const svgSection = layerItem.querySelector('.marker-svg-section');
    const removeBtn = layerItem.querySelector('.svg-marker-remove-button');

    const isSvgMode = Boolean(record.svgMarkerDataUrl && !record.markerPresetType);
    const selected = record.markerPresetType || (isSvgMode ? 'custom' : 'circle');

    if (markerTypeSelect) {
        markerTypeSelect.value = selected;
    }

    if (markerTypeDropdown) {
        markerTypeDropdown.setAttribute('data-selected', selected);
    }

    if (markerTypeOptions && markerTypeOptions.length > 0) {
        markerTypeOptions.forEach((opt) => {
            opt.classList.toggle('active', opt.getAttribute('data-value') === record.markerPresetType);
        });
    }

    if (markerTypeCurrent) {
        markerTypeCurrent.querySelectorAll('.marker-type-icon').forEach((el) => {
            el.className = 'marker-type-icon marker-type-icon-' + selected;
        });
    }

    if (svgSection) {
        // Always keep SVG upload UI visible for point layers
        svgSection.style.display = record.isPointLayer ? 'flex' : 'none';
    }

    if (removeBtn) {
        removeBtn.style.display = record.svgMarkerDataUrl ? 'inline-flex' : 'none';
    }

    const pointColorControl = layerItem.querySelector('[data-vector-color="color"]');
    if (pointColorControl && record.isPointLayer) {
        pointColorControl.disabled = isSvgMode;
        pointColorControl.setAttribute('aria-disabled', String(isSvgMode));
        pointColorControl.title = isSvgMode ? 'Point Color is unavailable for custom SVG markers' : 'Point Color';
    }

    // Keep stroke controls visible while disabling edits for custom SVG markers.
    const strokeSection = layerItem.querySelector('.marker-stroke-section');
    const markerStrokeToggle = layerItem.querySelector('.marker-stroke-enabled');
    if (strokeSection) {
        strokeSection.style.display = '';
        strokeSection.querySelectorAll('input,button,select').forEach((el) => {
            const disabled = isSvgMode || (el !== markerStrokeToggle && !record.markerStrokeEnabled);
            el.disabled = disabled;
            el.setAttribute('aria-disabled', String(disabled));
        });
        if (markerStrokeToggle) {
            markerStrokeToggle.checked = Boolean(record.markerStrokeEnabled);
        }
    }
}

function updateMarkerStrokeEnabled(checkbox, layerName, layerItem) {
    const record = getLayerRecord(layerName);

    if (!record || !record.isPointLayer || (record.svgMarkerDataUrl && !record.markerPresetType)) {
        return;
    }

    record.markerStrokeEnabled = checkbox.checked;

    // Keep the polygon control arrangement visible and disable its dependent editors.
    const strokeControls = layerItem.querySelector('.marker-stroke-controls');
    if (strokeControls) {
        strokeControls.querySelectorAll('input,button,select').forEach((el) => {
            el.disabled = !record.markerStrokeEnabled;
            el.setAttribute('aria-disabled', String(!record.markerStrokeEnabled));
        });
    } else if (record.markerStrokeEnabled) {
        // If controls don't exist and we need to show them, rebuild the UI
        const strokeSection = layerItem.querySelector('.marker-stroke-section');
        if (strokeSection) {
            strokeSection.innerHTML = `
                <div class="control-row polygon-stroke-toggle-row marker-stroke-toggle-row"><label><span>Show Stroke</span><input type="checkbox" class="marker-stroke-enabled" aria-label="Show Stroke" checked></label></div>
                <div class="marker-stroke-controls">
                    <div class="control-row">
                        <label>
                            <span>Stroke Color</span>
                            ${colorSwatchMarkup('markerStrokeColor', 'Stroke Color', record.markerStrokeColor || record.color, 'color-picker polygon-stroke-picker')}
                        </label>
                    </div>
                    <div class="control-row control-row-stack polygon-width-row marker-stroke-width-row">
                        <div class="transparency-header">
                            <span class="control-label">Stroke Width</span>
                            <span class="polygon-width-value marker-stroke-width-value">${record.markerStrokeWidth}px</span>
                        </div>
                        <div class="transparency-control">
                            <input
                                type="range"
                                class="polygon-width-slider marker-stroke-width-slider"
                                min="0"
                                max="4"
                                step="1"
                                value="${record.markerStrokeWidth}"
                                title="Stroke Width"
                                aria-label="Stroke Width"
                            >
                        </div>
                    </div>
                </div>
            `;

            // Re-attach event listeners for the new elements
            const newCheckbox = strokeSection.querySelector('.marker-stroke-enabled');
            const newWidthSlider = strokeSection.querySelector('.marker-stroke-width-slider');

            if (newCheckbox) {
                newCheckbox.addEventListener('pointerdown', (event) => event.stopPropagation());
                newCheckbox.addEventListener('click', (event) => event.stopPropagation());
                newCheckbox.addEventListener('change', () => updateMarkerStrokeEnabled(newCheckbox, layerName, layerItem));
            }

            if (newWidthSlider) {
                newWidthSlider.addEventListener('pointerdown', (event) => event.stopPropagation());
                newWidthSlider.addEventListener('click', (event) => event.stopPropagation());
                newWidthSlider.addEventListener('input', () => updateMarkerStrokeWidth(newWidthSlider));
                newWidthSlider.addEventListener('change', () => updateMarkerStrokeWidth(newWidthSlider));
            }

            strokeSection.querySelectorAll('.marker-stroke-controls input, .marker-stroke-controls button, .marker-stroke-controls select').forEach((el) => {
                el.disabled = false;
                el.setAttribute('aria-disabled', 'false');
            });
        }
    }

    updateManagedLayerStyle(layerName);
}

function updateMarkerStrokeColor(colorPicker, layerName) {
    const newColor = colorPicker.value;
    const record = getLayerRecord(layerName);

    if (!record || !record.isPointLayer || (record.svgMarkerDataUrl && !record.markerPresetType)) {
        return;
    }

    record.markerStrokeColor = newColor;
    updateManagedLayerStyle(layerName);
}

function updateMarkerStrokeWidth(slider) {
    const strokeWidth = Number(slider.value);
    const layerItem = slider.closest('.layer-item');
    const layerName = layerItem.querySelector('.layer-name').textContent;
    const record = getLayerRecord(layerName);

    const valueEl = layerItem?.querySelector('.marker-stroke-width-value');
    if (valueEl) {
        valueEl.textContent = `${strokeWidth}px`;
    }

    if (!record || !record.isPointLayer || (record.svgMarkerDataUrl && !record.markerPresetType) || !Number.isFinite(strokeWidth)) {
        return;
    }

    record.markerStrokeWidth = strokeWidth;
    updateManagedLayerStyle(layerName);
}

function updateSvgMarkerPreview(layerItem, dataUrl) {
    if (!layerItem) {
        return;
    }
    const statusEl = layerItem.querySelector('.svg-marker-upload-status');
    if (statusEl) {
        statusEl.textContent = dataUrl ? 'Uploaded' : 'None';
    }
}

function handleSvgMarkerUpload(event, layerName) {
    const files = Array.from(event.target.files || []);
    const layerItem = event.target.closest('.layer-item');
    const record = getLayerRecord(layerName);

    if (!record || files.length === 0) {
        return;
    }

    const validFiles = files.filter((file) => file.type === 'image/svg+xml' || file.name.toLowerCase().endsWith('.svg'));
    if (validFiles.length === 0) {
        showToast('SVG Upload Failed', 'Only SVG files are supported.', 'error');
        event.target.value = '';
        return;
    }

    const loadFilePromises = validFiles.map((file, index) => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = reader.result;
            if (typeof result !== 'string' || !result.startsWith('data:image/svg+xml')) {
                reject(new Error(`Invalid SVG file: ${file.name}`));
                return;
            }
            resolve({
                id: createSvgMarkerId(file.name),
                name: file.name,
                dataUrl: result
            });
        };
        reader.onerror = () => reject(new Error(`Unable to read SVG file: ${file.name}`));
        reader.readAsDataURL(file);
    }));

    Promise.allSettled(loadFilePromises).then((results) => {
        const galleryItems = results
            .filter((item) => item.status === 'fulfilled')
            .map((item) => item.value);

        if (galleryItems.length === 0) {
            showToast('SVG Upload Failed', 'No valid SVG files were uploaded.', 'error');
            event.target.value = '';
            return;
        }

        // Combine existing gallery with new uploads but dedupe by dataUrl to avoid duplicates
        const existing = Array.isArray(record.svgMarkerGallery) ? record.svgMarkerGallery : [];
        const combined = [...existing, ...galleryItems];
        const seen = new Set();
        const unique = [];
        for (const it of combined) {
            if (!it || !it.dataUrl) continue;
            if (seen.has(it.dataUrl)) continue;
            seen.add(it.dataUrl);
            unique.push(it);
        }
        record.svgMarkerGallery = unique;
        record.activeSvgMarkerIndex = Math.max(0, record.svgMarkerGallery.length - 1);
        syncSvgMarkerState(record);
        record.markerPresetType = null;

        const markerTypeSelect = layerItem.querySelector('.marker-type-select');
        if (markerTypeSelect) {
            markerTypeSelect.value = 'custom';
        }

        syncMarkerTypeWidgets(record, layerItem);
        updateManagedLayerStyle(layerName);
        updateSvgMarkerPreview(layerItem, record.svgMarkerDataUrl);
        renderSvgMarkerGallery(record, layerItem);
        event.target.value = '';
    });
}

export function updateLayerOpacity(slider) {
    updateLayerOpacityValue(slider);
}

export function commitLayerOpacity(slider) {
    commitLayerOpacityValue(slider);
}

export async function removeLayer(event, layerItem = null) {
    event.stopPropagation();

    layerItem ||= event.target.closest('.layer-item');
    const layerName = getLayerItemName(layerItem);
    if (!layerName || !await confirmDestructiveAction({
        title: 'Remove Layer?',
        message: `Remove "${layerName}"?`,
        confirmLabel: 'Remove'
    })) {
        return;
    }

    const recordBeforeRemoval = getLayerRecord(layerName);
    removeLayerItem(layerName);
    if (recordBeforeRemoval && !getLayerRecord(layerName)) {
        showToast('Layer Removed', `"${escapeHtml(layerName)}" has been removed successfully.`, 'success');
    }
}

export function removeLayerItem(layerName) {
    const layerList = document.getElementById('layerList');
    const layerItem = Array.from(layerList?.querySelectorAll('.layer-item') || [])
        .find((item) => getLayerItemName(item) === layerName);

    if (!layerItem) {
        if (layerNameTooltipAnchor?.textContent === layerName) hideLayerNameTooltip();
        removeManagedLayer(layerName);
        return;
    }

    const wasActive = layerItem.classList.contains('active');
    reorderCleanup?.cancel();
    if (layerNameTooltipAnchor && layerItem.contains(layerNameTooltipAnchor)) hideLayerNameTooltip();
    removeManagedLayer(layerName);

    const body = layerItem.parentElement;
    layerItem.remove();
    if (!body.children.length) {
        if (body.classList.contains('map-layer-list')) { reorderCleanup?.dispose(); reorderCleanup = null; }
        body.previousElementSibling.remove();
        body.remove();
    }
    syncLayerListOrder();

    if (layerList.querySelectorAll('.layer-item').length === 0) {
        layerList.innerHTML = getEmptyStateMarkup();
    }

    if (wasActive) {
        document.querySelectorAll('.layer-item').forEach((item) => item.classList.remove('active'));
        setCurrentLayerName(null);
    }

    syncLabelAttributeControl();
}

