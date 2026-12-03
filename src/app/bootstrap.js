import { activateAnnotation, activateDrawing, activateMeasureArea, activateMeasureDistance, bindAnnotationControls, bindAnnotationVisibilityToggle, cancelAnnotation, clearAnnotations, clearDrawings, clearMeasurements, deleteAnnotation, deleteSelectedDrawing, deleteSelectedMeasurement, editAnnotation, getSelectedAnnotationMode, initializeAnnotationInteractions, initializeDrawingSelectionControls, initializeMeasurementControls, selectAnnotationForDeletion, submitAnnotation } from '../tools/annotation-tool.js';
import { downloadMap, initializeShareRecipients, renderMapPreview, sendMap, updateExportFormatLabel } from '../tools/export-share.js';
import { initializeMap } from '../map/map-init.js';
import { changeBasemapLayer } from '../map/layer-manager.js';
import { clearCsvSelection, clearFileSelection, clearGeoJSONSelection, clearKmlSelection, fetchGpLayersFromForm, fetchWmsCapabilitiesFromForm, handleCsvSelect, handleFileSelect, handleGeoJSONSelect, handleKmlSelect, initializeGpLayerForm, initializeUploadForm, initializeWmsLayerForm, submitUpload, updateDataSection } from '../tools/upload-tool.js';
import { commitLayerOpacity, removeLayer, selectLayer, updateLayerColor, updateLayerOpacity, updateLineStrokeWidth } from '../ui/layers-panel.js';
import { bindModalEscapeDismissal, bindModalOverlayDismissal, closeModal, openModal, toggleSection } from '../ui/modal.js';
import { initializeGeospatialDataModal, openAddGeospatialData } from '../ui/geospatial-data-modal.js';
import { initializeLocationSearch } from '../ui/location-search.js';
import { initializeLabelAttributeControl, openAttributeTable } from '../ui/sidebar.js';
import { initializeLayersSidebar } from '../ui/layers-sidebar.js';
import { initializeToolsSidebar } from '../ui/tools-sidebar.js';
import { initializeResponsiveWorkspace } from '../ui/responsive-workspace.js';
import { initializeWorkspaceStatus } from '../ui/workspace-status.js';
import { showToast } from '../ui/toast.js';
import { bindAnnotationPopupDismissal } from '../ui/toolbar.js';
import { initializeFeatureSaving, loadFeaturesFromFile, openFeatureSaveDialog, saveSelectedFeatures } from '../ui/feature-saving.js';
import { handleGeoPackageSelect, clearGeoPackageSelection } from '../tools/upload-tool.js';
import { captureExternalKmlLink, initializeExternalKmlImport } from './external-kml-import.js';

function runOptionalStartupStep(label, callback) {
    try {
        const result = callback();
        if (result && typeof result.catch === 'function') {
            result.catch((error) => {
                console.warn(`[startup] ${label} failed`, error);
            });
        }
    } catch (error) {
        console.warn(`[startup] ${label} failed`, error);
    }
}

function revealAppShell() {
    const markReady = () => {
        document.body.classList.remove('app-booting');
        document.body.classList.add('app-ready');
    };

    if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => {
            window.requestAnimationFrame(markReady);
        });
        return;
    }

    markReady();
}

function openModalWithHooks(modalId) {
    openModal(modalId, {
        onOpen: modalId === 'exportModal'
            ? () => runOptionalStartupStep('export preview render', () => renderMapPreview('export:open', 'export'))
            : modalId === 'shareModal'
                ? () => runOptionalStartupStep('share preview render', () => renderMapPreview('share:open', 'share'))
                : undefined
    });
}

function syncBasemapSelectTitle() {
    const basemapSelect = document.getElementById('basemapSelect');
    if (!basemapSelect) {
        return;
    }

    const selectedOption = basemapSelect.options[basemapSelect.selectedIndex];
    basemapSelect.title = selectedOption ? selectedOption.text : '';
}

function bindGlobalHandlers() {
    window.showToast = showToast;
    window.openModal = openModalWithHooks;
    window.openAddGeospatialData = openAddGeospatialData;
    window.closeModal = closeModal;
    window.toggleSection = toggleSection;
    window.handleFileSelect = handleFileSelect;
    window.handleGeoJSONSelect = handleGeoJSONSelect;
    window.handleKmlSelect = handleKmlSelect;
    window.handleCsvSelect = handleCsvSelect;
    window.handleGeoPackageSelect = handleGeoPackageSelect;
    window.clearGeoPackageSelection = clearGeoPackageSelection;
    window.clearFileSelection = clearFileSelection;
    window.clearGeoJSONSelection = clearGeoJSONSelection;
    window.clearKmlSelection = clearKmlSelection;
    window.clearCsvSelection = clearCsvSelection;
    window.updateDataSection = updateDataSection;
    window.submitUpload = submitUpload;
    window.selectLayer = selectLayer;
    window.updateLayerColor = updateLayerColor;
    window.updateLayerOpacity = updateLayerOpacity;
    window.updateLineStrokeWidth = updateLineStrokeWidth;
    window.commitLayerOpacity = commitLayerOpacity;
    window.removeLayer = removeLayer;
    window.openAttributeTable = openAttributeTable;
    window.activateAnnotation = activateAnnotation;
    window.activateDrawing = activateDrawing;
    window.clearDrawings = clearDrawings;
    window.deleteSelectedDrawing = deleteSelectedDrawing;
    window.activateMeasureDistance = activateMeasureDistance;
    window.activateMeasureArea = activateMeasureArea;
    window.deleteSelectedMeasurement = deleteSelectedMeasurement;
    window.clearMeasurements = clearMeasurements;
    window.clearAnnotations = clearAnnotations;
    window.submitAnnotation = submitAnnotation;
    window.cancelAnnotation = cancelAnnotation;
    window.editAnnotation = editAnnotation;
    window.deleteAnnotation = deleteAnnotation;
    window.changeBasemap = changeBasemapLayer;
    window.fetchWMSCapabilities = fetchWmsCapabilitiesFromForm;
    window.fetchGPLayers = fetchGpLayersFromForm;
    window.downloadMap = downloadMap;
    window.updateExportFormatLabel = updateExportFormatLabel;
    window.renderMapPreview = renderMapPreview;
    window.sendMap = sendMap;
    initializeShareRecipients();
    window.openFeatureSaveDialog = openFeatureSaveDialog;
    window.saveSelectedFeatures = saveSelectedFeatures;
    window.loadFeaturesFromFile = loadFeaturesFromFile;
}

export function bootstrapApp() {
    try {
        captureExternalKmlLink();
        bindModalOverlayDismissal();
        initializeMap({
            getSelectedAnnotationMode,
            onAnnotationSelect: selectAnnotationForDeletion
        });
        bindGlobalHandlers();
        syncBasemapSelectTitle();
        runOptionalStartupStep('layers sidebar init', () => initializeLayersSidebar());
        runOptionalStartupStep('tools sidebar init', () => initializeToolsSidebar());
        runOptionalStartupStep('responsive workspace init', () => initializeResponsiveWorkspace());
        runOptionalStartupStep('label attribute control init', () => initializeLabelAttributeControl());

        runOptionalStartupStep('location search init', () => initializeLocationSearch());
        runOptionalStartupStep('annotation interaction init', () => initializeAnnotationInteractions());
        runOptionalStartupStep('modal escape dismissal binding', () => bindModalEscapeDismissal());
        runOptionalStartupStep('annotation controls init', () => bindAnnotationControls());
        runOptionalStartupStep('annotation visibility toggle init', () => bindAnnotationVisibilityToggle());
        runOptionalStartupStep('drawing selection controls init', () => initializeDrawingSelectionControls());
        runOptionalStartupStep('measurement controls init', () => initializeMeasurementControls());
        runOptionalStartupStep('workspace status init', () => initializeWorkspaceStatus());
        runOptionalStartupStep('feature saving init', () => initializeFeatureSaving());
        runOptionalStartupStep('upload form init', () => initializeUploadForm());
        runOptionalStartupStep('WMS form init', () => initializeWmsLayerForm());
        runOptionalStartupStep('GP form init', () => initializeGpLayerForm());
        runOptionalStartupStep('geospatial data modal init', () => initializeGeospatialDataModal());
        runOptionalStartupStep('annotation popup dismissal binding', () => bindAnnotationPopupDismissal(cancelAnnotation));
        void initializeExternalKmlImport();
    } catch (error) {
        console.error('[startup] critical bootstrap failure', error);
        showToast('Startup Issue', 'Some tools failed to initialize.', 'warning', 3500);
    } finally {
        revealAppShell();
    }
}
