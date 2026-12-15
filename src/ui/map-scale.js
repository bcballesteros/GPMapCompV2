import { fromUserCoordinate } from 'ol/proj.js';
import {
    getResolutionForScale,
    getScaleDenominator,
    NOMINAL_SCALE_TOLERANCE,
    parseScaleDenominator
} from '../map/nominal-scale.js';

const presetScales = [5000, 10000, 25000, 50000, 100000, 250000, 500000, 1000000];
const integers = new Intl.NumberFormat('en-US');

function formatScale(denominator) {
    if (denominator === null) return 'Unavailable';
    if (denominator < 1) return `${integers.format(Math.round(1 / denominator))}:1`;
    return `1:${integers.format(Math.round(denominator))}`;
}

export function initializeMapScale(map) {
    const current = document.getElementById('currentMapScale');
    const select = document.getElementById('mapScaleSelect');
    const custom = document.getElementById('customMapScale');
    const input = document.getElementById('mapScaleDenominator');
    const clear = document.getElementById('mapScaleClear');
    const status = document.getElementById('mapScaleStatus');
    for (const denominator of presetScales) {
        select.add(new Option(formatScale(denominator), denominator), select.lastElementChild);
    }

    let lastView;
    function sync(viewState) {
        const view = map.getView();
        const denominator = getScaleDenominator(viewState);
        const label = formatScale(denominator);
        if (lastView !== view || current.textContent !== label) {
            current.textContent = label;
            if (!input.hasAttribute('aria-invalid')) status.textContent = '';
        }
        lastView = view;
        if (select.value !== 'custom') {
            const rounded = Math.round(denominator);
            const selected = presetScales.includes(rounded) ? String(rounded) : '';
            if (select.value !== selected) select.value = selected;
        }
    }

    function applyScale(denominator) {
        const view = map.getView();
        const viewState = view.getState();
        const userCenter = view.getCenter();
        const rotation = view.getRotation();
        const target = getResolutionForScale(denominator, viewState,
            view.getConstrainedResolution(0), view.getConstrainedResolution(Infinity));
        const resolution = target === null ? null : view.getConstrainedResolution(target);
        let message;
        if (resolution === null || getScaleDenominator({ ...viewState, resolution }) === null) {
            message = 'Scale is unavailable for this map view.';
        } else if (view.getInteracting()) {
            message = 'Finish moving the map, then try again.';
        } else {
            const center = fromUserCoordinate(userCenter, viewState.projection);
            if (view.getConstrainedCenter(center, resolution).some((value, i) => value !== center[i]) ||
                rotation !== view.getConstraints().rotation(rotation)) {
                message = 'This scale would shift the map center or rotation. Move the map and try again.';
            } else {
                view.cancelAnimations();
                // A constrained pan can leave a target center beyond the visible center.
                view.setCenter(userCenter);
                view.setResolution(resolution);
            }
        }

        const achievedState = view.getState();
        sync(achievedState);
        const actual = getScaleDenominator(achievedState);
        if (!message && Math.abs(actual / denominator - 1) > NOMINAL_SCALE_TOLERANCE) {
            message = `Requested scale is outside this view’s available scales. Using ${formatScale(actual)}.`;
        }
        status.textContent = message || '';
    }

    select.addEventListener('change', () => {
        custom.hidden = select.value !== 'custom';
        input.removeAttribute('aria-invalid');
        status.textContent = '';
        if (select.value && custom.hidden) applyScale(Number(select.value));
    });

    input.addEventListener('input', () => {
        input.removeAttribute('aria-invalid');
        status.textContent = '';
        clear.hidden = !input.value.trim();
    });

    clear.addEventListener('click', () => {
        input.value = '';
        input.removeAttribute('aria-invalid');
        status.textContent = '';
        clear.hidden = true;
        input.focus();
    });

    custom.addEventListener('submit', event => {
        event.preventDefault();
        const denominator = parseScaleDenominator(input.value);
        if (denominator === null) {
            input.setAttribute('aria-invalid', 'true');
            status.textContent = 'Enter a positive scale denominator, such as 25,000.';
            input.focus();
            return;
        }
        input.removeAttribute('aria-invalid');
        applyScale(denominator);
    });

    // Use the same rendered viewport state as ScaleLine, including during animation.
    map.on('postrender', event => {
        if (event.frameState) sync(event.frameState.viewState);
    });
    sync(map.getView().getState());
}
