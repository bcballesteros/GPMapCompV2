import assert from 'node:assert/strict';
import test from 'node:test';
import { addCoordinateTransforms, addProjection, get, transform } from 'ol/proj.js';
import Projection from 'ol/proj/Projection.js';
import { register } from 'ol/proj/proj4.js';
import { apply, compose, create, makeInverse } from 'ol/transform.js';
import proj4 from 'proj4';
import { calculateOutputScaleBar, OutputScaleBarError } from '../src/services/output-scale-bar.js';

proj4.defs('EPSG:32651', '+proj=utm +zone=51 +datum=WGS84 +units=m');
register(proj4);

function renderedFrame(projection, lonLat, resolution, rotation, size) {
    const [x, y] = transform(lonLat, 'EPSG:4326', projection);
    const matrix = compose(create(), size[0] / 2, size[1] / 2, 1 / resolution, -1 / resolution, -rotation, -x, -y);
    return { size, projection: get(projection), transform: makeInverse(create(), matrix) };
}

// PROJ geod_inverse with a=6378137 and f=1/298.257223563 supplies the
// reference distance at the two rendered endpoints, independent of Proj4js.
const referenceCases = [
    ['low latitude Mercator', 'EPSG:3857', [121, 14], 10, 0, [2560, 1440], [2560, 1440], '2 km', 206, 1999.706259724],
    ['rotated high latitude portrait', 'EPSG:3857', [121, 65], 40, 0.38, [1250, 2560], [1250, 2560], '2 km', 117, 1998.322391094],
    ['geographic landscape with pixel rounding', 'EPSG:4326', [179.97, -35], 0.00091, -0.6, [1060, 502], [2121, 1003], '10 km', 224, 9986.023900668],
    ['rotated WGS 84 UTM', 'EPSG:32651', [122, 16], 0.28, -0.9, [2560, 1900], [2560, 1900], '100 m', 357, 99.985737850],
    ['baseline crossing the antimeridian', 'EPSG:4326', [183.608, 40], 0.003, 0, [2560, 1500], [2560, 1500], '50 km', 189, 49872.526290016],
    ['broad geographic view', 'EPSG:4326', [10, 28], 0.12, 0, [2560, 1000], [2560, 1000], '1000 km', 83, 994891.992291387],
    ['nearly equatorial local view', 'EPSG:4326', [10, 0], 0.000001, 0, [2560, 1440], [2560, 1440], '20 m', 180, 20.037508341]
];

for (const [name, projection, center, resolution, rotation, size, output, label, length, reference] of referenceCases) {
    test(`scale bar matches the independent WGS 84 reference for ${name}`, (t) => {
        const frame = renderedFrame(projection, center, resolution, rotation, size);
        const bar = calculateOutputScaleBar(frame, ...output);
        assert.equal(bar.label, label);
        assert.equal(bar.length, length);
        assert.ok(bar.x > 0 && bar.x + bar.length < output[0] && bar.y + bar.barHeight / 2 < output[1]);
        const error = Math.abs(reference - bar.meters) / bar.meters;
        assert.ok(error <= 0.01);
        t.diagnostic(`${bar.label}, ${length} px, reference ${reference} m, ${(error * 100).toFixed(4)}% error`);
        if (name === 'baseline crossing the antimeridian') {
            assert.ok(apply(frame.transform, [bar.x, bar.y])[0] < 180);
            assert.ok(apply(frame.transform, [bar.x + bar.length, bar.y])[0] > 180);
        }
    });
}

test('traditional labels cover representative distances and the midpoint matches its WGS 84 position', () => {
    const center = [121, 14];
    const size = [2560, 1440];
    const targets = [
        [20, '20 m', '10'], [100, '100 m', '50'], [500, '500 m', '250'], [1000, '1 km', '0.5'],
        [2000, '2 km', '1'], [5000, '5 km', '2.5'], [100000, '100 km', '50']
    ];
    for (const [target, expected, expectedMidpoint] of targets) {
        const resolution = target / (250 * Math.cos(center[1] * Math.PI / 180));
        const frame = renderedFrame('EPSG:3857', center, resolution, 0, size);
        const bar = calculateOutputScaleBar(frame, ...size);
        assert.equal(bar.label, expected);
        assert.equal(bar.midpointLabel, expectedMidpoint);

        const coordinateAt = pixel => apply(frame.transform, [bar.x + pixel, bar.y]);
        const toLonLat = coordinate => transform(coordinate, 'EPSG:3857', 'EPSG:4326');
        const start = toLonLat(coordinateAt(0));
        const end = toLonLat(coordinateAt(bar.length));
        const midpoint = toLonLat(coordinateAt(Math.round(bar.length / 2)));
        const geodesic = proj4('EPSG:4326', `+proj=aeqd +lat_0=${start[1]} +lon_0=0 +ellps=WGS84 +units=m`);
        const distanceFromStart = point => {
            const deltaLongitude = ((point[0] - start[0] + 180) % 360 + 360) % 360 - 180;
            return Math.hypot(...geodesic.forward([deltaLongitude, point[1]]));
        };
        const referenceEndpoint = distanceFromStart(end);
        const labeledEndpoint = Number.parseFloat(bar.label) * (bar.meters >= 1000 ? 1000 : 1);
        assert.ok(Math.abs(referenceEndpoint - labeledEndpoint) <= labeledEndpoint * 0.01,
            `${bar.label} endpoint ${labeledEndpoint} is within 1% of its measured position ${referenceEndpoint}`);
        const deltaLongitude = ((midpoint[0] - start[0] + 180) % 360 + 360) % 360 - 180;
        const referenceMidpoint = Math.hypot(...geodesic.forward([deltaLongitude, midpoint[1]]));
        const labeledMidpoint = Number(bar.midpointLabel) * (bar.meters >= 1000 ? 1000 : 1);
        const nominalMidpoint = bar.meters / 2;
        assert.ok(Math.abs(referenceMidpoint - nominalMidpoint) <= nominalMidpoint * 0.01,
            `${bar.label} nominal midpoint is within 1% of its measured position`);
        assert.ok(Math.abs(referenceMidpoint - labeledMidpoint) <= referenceMidpoint * 0.01,
            `${bar.label} midpoint ${bar.midpointLabel} represents ${referenceMidpoint} m within 1%`);
        assert.ok(!/\.\d*0$/.test(bar.midpointLabel), `No trailing decimal zero in ${bar.midpointLabel}`);
    }
});

test('unmeasurable frames report why the scale bar is unavailable', () => {
    const unknown = new Projection({ code: 'TEST:unregistered', units: 'm' });
    const nonlinear = new Projection({ code: 'TEST:nonlinear', units: 'm' });
    addProjection(nonlinear);
    addCoordinateTransforms(nonlinear, 'EPSG:4326', ([x, y]) => [x ** 3 / 1e6, y / 1000],
        ([lon, lat]) => [Math.cbrt(lon * 1e6), lat * 1000]);
    const frame = renderedFrame('EPSG:4326', [0, 0], 0.002, 0, [2560, 1440]);
    for (const rejected of [
        null,
        { ...frame, projection: unknown },
        renderedFrame('EPSG:4326', [0, 0], 0.2, 0, [2560, 1000]), // Repeated worlds.
        renderedFrame('EPSG:4326', [0, -88], 0.01, 0, [2560, 1000]), // Outside the projection.
        renderedFrame('EPSG:4326', [0, 89.9999], 1e-8, 0, [2560, 1000]), // Near-pole inverse shortcut.
        renderedFrame(nonlinear, [0.16, 0], 0.5, 0, [2400, 1440]) // Highly variable ground scale.
    ]) assert.throws(() => calculateOutputScaleBar(rejected, 2560, 1440), OutputScaleBarError);
    assert.throws(() => calculateOutputScaleBar(frame, 200, 1440), /clear Include Scale Bar/);
});
