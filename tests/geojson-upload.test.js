import assert from 'node:assert/strict';
import test from 'node:test';
import { parseUploadFile } from '../src/services/shapefile-service.js';

const point = { type: 'Point', coordinates: [121, 14] };
const feature = { type: 'Feature', id: 'station-1', geometry: point, properties: { name: 'Station' } };
const parse = (contents, name = 'dataset.json') => parseUploadFile({
    type: 'geojson', file: new File([JSON.stringify(contents)], name)
});

test('GeoJSON accepts feature collections, individual features and geometries', async () => {
    for (const contents of [{ type: 'FeatureCollection', features: [feature] }, feature, point]) {
        const result = await parse(contents);
        assert.equal(result.geojson.type, 'FeatureCollection');
        assert.deepEqual(result.geojson.features[0].geometry, point);
        assert.equal(result.features[0].getGeometry().getType(), 'Point');
        if (contents !== point) {
            assert.equal(result.features[0].getId(), 'station-1');
            assert.equal(result.features[0].get('name'), 'Station');
        }
    }
});

test('GeoJSON rejects unrecognized JSON and a collection with an invalid feature', async () => {
    await assert.rejects(parse({ name: 'arbitrary JSON' }, 'invalid.geojson'), /Select a GeoJSON file/);
    for (const geometry of [{ type: 'Unknown' }, { ...point, coordinates: ['121', 14] }]) {
        await assert.rejects(parse({
            type: 'FeatureCollection', features: [feature, { ...feature, geometry }]
        }), /invalid feature or geometry/);
    }
});
