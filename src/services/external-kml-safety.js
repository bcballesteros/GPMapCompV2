import { KML_NAMESPACES, validateKmlXml } from '../../shared/kml-xml.js';

// These budgets apply to automatic imports. The submission API also limits UTF-8 bytes.
const MAX_ELEMENTS = 400_000;
const MAX_FEATURES = 50_000;
const MAX_COORDINATES = 500_000;
const GX_NAMESPACE = 'http://www.google.com/kml/ext/2.2';
const KML_CONTAINERS = new Set([
    'kml', 'Document', 'Folder', 'Placemark', 'Point', 'LineString', 'LinearRing',
    'Polygon', 'MultiGeometry', 'outerBoundaryIs', 'innerBoundaryIs',
    'ExtendedData', 'SchemaData', 'Data'
]);
const KML_TEXT = new Set([
    'name', 'description', 'address', 'phoneNumber', 'open', 'visibility', 'when',
    'altitudeMode', 'extrude', 'tessellate', 'value', 'SimpleData', 'coordinates'
]);
const RESERVED_FIELDS = new Set([
    ...Object.getOwnPropertyNames(Object.prototype), 'prototype', 'geometry',
    'Style', 'styleUrl', 'value', 'displayName'
]);
const NUMBER = '[+-]?(?:\\d{1,32}(?:\\.\\d{1,32})?|\\.\\d{1,32})(?:e[+-]?\\d{1,3})?';
const TRACK_NUMBER = '[+-]?\\d{1,32}(?:\\.\\d{0,32})?(?:e[+-]?\\d{1,3})?';

function complexityError(limit, unit) {
    return Object.assign(new Error(`The KML exceeds the automatic import limit of ${limit.toLocaleString('en-US')} ${unit}.`), {
        code: 'KML_TOO_COMPLEX'
    });
}

export function prepareExternalKml(xml) {
    const safeDocument = document.implementation.createDocument(null, '');
    const frames = [{ node: safeDocument }];
    let features = 0;
    let coordinates = 0;
    const tuple = new RegExp(`(${NUMBER}),(${NUMBER})(?:,(${NUMBER}))?(?: |$)`, 'iy');
    const trackTuple = new RegExp(`^(${TRACK_NUMBER}) (${TRACK_NUMBER}) (${TRACK_NUMBER})$`, 'i');

    function countCoordinate(match) {
        if (!match || Math.abs(Number(match[1])) > 180 || Math.abs(Number(match[2])) > 90 ||
            (match[3] !== undefined && !Number.isFinite(Number(match[3])))) {
            throw new Error('Invalid KML coordinates.');
        }
        if (++coordinates > MAX_COORDINATES) throw complexityError(MAX_COORDINATES, 'coordinate tuples');
    }

    function finishText(node, value) {
        const name = node.localName;
        if (name === 'coordinates') {
            value = value.replace(/\s+/g, ' ').replace(/ *, */g, ',').trim();
            tuple.lastIndex = 0;
            while (tuple.lastIndex < value.length) countCoordinate(tuple.exec(value));
        } else if (name === 'coord') {
            value = value.replace(/\s+/g, ' ').trim();
            countCoordinate(trackTuple.exec(value));
        }
        node.textContent = value;
    }

    // Only create allowlisted KML elements and plain text. Styles, links, resource
    // attributes and embedded markup never become DOM nodes.
    validateKmlXml(xml, {
        maxElements: MAX_ELEMENTS,
        visitor: {
            openElement(name, namespace, field) {
                const parent = frames.at(-1);
                const frame = { text: parent.text };
                frames.push(frame);
                if (!parent.node || parent.text) return;

                const gx = namespace === GX_NAMESPACE;
                const kml = KML_NAMESPACES.has(namespace);
                const container = kml && KML_CONTAINERS.has(name) || gx && (name === 'Track' || name === 'MultiTrack');
                const text = kml && KML_TEXT.has(name) || gx && name === 'coord';
                if (!container && !text) return;
                if (name === 'Placemark' && ++features > MAX_FEATURES) throw complexityError(MAX_FEATURES, 'placemarks');

                const attribute = name === 'Data' || name === 'SimpleData';
                if (attribute && (!field || field.length > 128 || RESERVED_FIELDS.has(field) ||
                    /[\u0000-\u001f\u007f]/.test(field))) return;

                const node = safeDocument.createElementNS(namespace || null, name);
                parent.node.appendChild(node);
                frame.node = node;
                if (attribute) node.setAttribute('name', field);
                if (text) {
                    frame.text = { pieces: [], remaining: name === 'coordinates' || gx ? Infinity : 4096 };
                }
            },
            readsText() {
                return frames.at(-1).text?.remaining > 0;
            },
            text(value) {
                const text = frames.at(-1).text;
                const piece = value.slice(0, text.remaining);
                text.pieces.push(piece);
                text.remaining -= piece.length;
            },
            closeElement() {
                const { node, text } = frames.pop();
                if (node && text) finishText(node, text.pieces.join(''));
            }
        }
    });
    return safeDocument.documentElement;
}
