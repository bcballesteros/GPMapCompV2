import assert from 'node:assert/strict';
import test from 'node:test';
import { fromLonLat, get, getPointResolution, transform } from 'ol/proj.js';
import { register } from 'ol/proj/proj4.js';
import Projection from 'ol/proj/Projection.js';
import proj4 from 'proj4';
import {
    getResolutionForScale,
    getScaleDenominator,
    NOMINAL_SCALE_DPI,
    NOMINAL_SCALE_TOLERANCE,
    parseScaleDenominator
} from '../src/map/nominal-scale.js';

test('Web Mercator scale uses ground resolution at the current latitude', () => {
    assert.equal(NOMINAL_SCALE_DPI, 25.4 / 0.28);
    for (const latitude of [0, 14.6, 60, -75]) {
        const center = fromLonLat([120, latitude]);
        const viewState = { center, projection: get('EPSG:3857'), resolution: 240 };
        const expected = 240 * Math.cos(latitude * Math.PI / 180) / 0.00028;
        assert.ok(Math.abs(getScaleDenominator(viewState) / expected - 1) < 1e-12);
        for (const denominator of [5000, 25000, 1000000]) {
            const resolution = getResolutionForScale(denominator, viewState, 0.0005, 100000);
            const projectedResolution = denominator * 0.00028 / Math.cos(latitude * Math.PI / 180);
            assert.ok(Math.abs(resolution / projectedResolution - 1) < 1e-12);
        }
    }
});

test('geographic scale conversion reconciles OpenLayers ground resolution in both directions', () => {
    const projection = get('EPSG:4326');
    for (const latitude of [0, 14.6, 62, -70]) {
        const center = [18, latitude];
        const viewState = { projection, center, resolution: 0.3 };
        const expected = getPointResolution(projection, viewState.resolution, center, 'm') / 0.00028;
        assert.ok(Math.abs(getScaleDenominator(viewState) / expected - 1) < 1e-12);
        for (const denominator of [5000, 37500.75, 1000000, 950000000]) {
            const resolution = getResolutionForScale(denominator, viewState, 1e-9, 10);
            const achieved = getScaleDenominator({ ...viewState, resolution });
            assert.ok(Math.abs(achieved / denominator - 1) <= NOMINAL_SCALE_TOLERANCE);
        }
    }
});

test('requests respect resolution bounds and unsupported point resolution', () => {
    const state = { projection: get('EPSG:3857'), center: [0, 0], resolution: 20 };
    assert.equal(getResolutionForScale(0.1, state, 1, 100), 1);
    assert.equal(getResolutionForScale(1e300, state, 1, 100), 100);
    assert.equal(getResolutionForScale(0, state, 1, 100), null);
    const projection = new Projection({ code: 'UNSUPPORTED', units: 'unknown' });
    assert.equal(getScaleDenominator({ ...state, projection }), null);
    assert.equal(getScaleDenominator({ ...state, resolution: NaN }), null);
});

test('registered UTM projection uses local ground metres rather than raw grid metres', () => {
    proj4.defs('EPSG:32651', '+proj=utm +zone=51 +datum=WGS84 +units=m +no_defs');
    register(proj4);
    const projection = get('EPSG:32651');
    const center = transform([121, 14.6], 'EPSG:4326', projection);
    const viewState = { projection, center, resolution: 20 };
    const expected = getPointResolution(projection, 20, center, 'm') / 0.00028;
    assert.ok(Math.abs(getScaleDenominator(viewState) / expected - 1) < 1e-12);
    const target = getResolutionForScale(25000, viewState, 0.001, 10000);
    assert.ok(Math.abs(getScaleDenominator({ ...viewState, resolution: target }) / 25000 - 1) <= NOMINAL_SCALE_TOLERANCE);
});

test('custom scale validation accepts positive decimals and correctly grouped commas', () => {
    assert.equal(parseScaleDenominator(' 25,000.75 '), 25000.75);
    assert.equal(parseScaleDenominator('0.5'), 0.5);
    assert.equal(parseScaleDenominator('00020'), 20);
    for (const value of ['', '0', '-20', '1:25000', '3e5', 'NaN', 'Infinity', '1,00', '1,000,00', '10 000', '9'.repeat(310)]) {
        assert.equal(parseScaleDenominator(value), null, value);
    }
});
