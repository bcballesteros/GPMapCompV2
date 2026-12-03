// Match the KML namespaces supported by the existing OpenLayers reader.
export const KML_NAMESPACES = new Set([
  '', 'http://earth.google.com/kml/2.0', 'http://earth.google.com/kml/2.1',
  'http://earth.google.com/kml/2.2', 'http://www.opengis.net/kml/2.2',
]);
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/';
const XINCLUDE_NAMESPACE = 'http://www.w3.org/2001/XInclude';
const MAX_DEPTH = 128;
const MAX_ATTRIBUTES = 128;
const MAX_NAMESPACE_LENGTH = 4096;
const INVALID_CHAR = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const SPACE = /[ \t\r\n]+/y;
const DECLARATION = /<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(['"])1\.0\1(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(['"])[Uu][Tt][Ff]-8\2)?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(['"])(?:yes|no)\3)?[ \t\r\n]*\?>/y;
// XML 1.0 NameStartChar and NameChar, excluding the namespace separator.
const NAME_START = 'A-Z_a-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\u{10000}-\u{EFFFF}';
const NC_NAME = `[${NAME_START}][${NAME_START}0-9.\u00B7\u0300-\u036F\u203F-\u2040-]*`;
const QUALIFIED_NAME = new RegExp(`${NC_NAME}(?::${NC_NAME})?`, 'uy');
const ENTITIES = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };
const REFERENCE = /&(?:(amp|lt|gt|apos|quot)|#(?:x([0-9a-fA-F]+)|([0-9]+)));|&/g;

class KmlXmlError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function invalidXml() {
  throw new KmlXmlError('INVALID_KML', 'Submit a well-formed UTF-8 KML document.');
}

function unsafeXml() {
  throw new KmlXmlError('UNSAFE_XML', 'DTD declarations, processing instructions, and XInclude are unsupported.');
}

function xmlLimit(message) {
  throw new KmlXmlError('KML_TOO_COMPLEX', message);
}

function decodeReference(reference, named, hex, decimal) {
  if (named) return ENTITIES[named];
  if (reference === '&') invalidXml();
  const codePoint = hex ? Number.parseInt(hex, 16) : Number(decimal);
  if (codePoint > 0x10ffff) invalidXml();
  const character = String.fromCodePoint(codePoint);
  if (INVALID_CHAR.test(character)) invalidXml();
  return character;
}

function validateReferences(value) {
  if (!value.includes('&')) return;
  REFERENCE.lastIndex = 0;
  let match;
  while ((match = REFERENCE.exec(value))) {
    decodeReference(match[0], match[1], match[2], match[3]);
  }
}

function splitName(name) {
  const separator = name.indexOf(':');
  return separator < 0 ? ['', name] : [name.slice(0, separator), name.slice(separator + 1)];
}

// Validate structure and namespaces without resolving resources. A visitor can
// consume validated elements without parsing the original into a DOM.
export function validateKmlXml(xml, { maxElements = Infinity, visitor } = {}) {
  if (INVALID_CHAR.test(xml)) invalidXml();
  const elements = [];
  const namespaces = new Map([['', ''], ['xml', XML_NAMESPACE]]);
  let rootSeen = false;
  let position = 0;
  let elementCount = 0;

  function read(pattern) {
    pattern.lastIndex = position;
    const match = pattern.exec(xml);
    if (match) position = pattern.lastIndex;
    return match?.[0];
  }

  function readName() {
    const name = read(QUALIFIED_NAME);
    if (!name) invalidXml();
    return name;
  }

  function skipSection(startLength, endMarker) {
    const start = position + startLength;
    const end = xml.indexOf(endMarker, start);
    if (end < 0) invalidXml();
    position = end + endMarker.length;
    return xml.slice(start, end);
  }

  function closeElement() {
    const { previousNamespaces } = elements.pop();
    for (const [prefix, uri] of previousNamespaces) {
      if (uri === undefined) namespaces.delete(prefix);
      else namespaces.set(prefix, uri);
    }
    visitor?.closeElement();
  }

  function readStartTag() {
    if (++elementCount > maxElements) {
      xmlLimit(`The KML exceeds the automatic import limit of ${maxElements.toLocaleString('en-US')} XML elements.`);
    }
    if (elements.length >= MAX_DEPTH) xmlLimit(`The KML exceeds the XML nesting limit of ${MAX_DEPTH} levels.`);
    const name = readName();
    const attributes = new Map();
    const previousNamespaces = new Map();
    while (true) {
      const whitespace = read(SPACE);
      if (xml[position] === '>' || xml.startsWith('/>', position)) break;
      if (!whitespace) invalidXml();
      if (attributes.size >= MAX_ATTRIBUTES) {
        xmlLimit(`The KML exceeds the limit of ${MAX_ATTRIBUTES} XML attributes per element.`);
      }
      const attribute = readName();
      if (attributes.has(attribute)) invalidXml();
      read(SPACE);
      if (xml[position++] !== '=') invalidXml();
      read(SPACE);
      const quote = xml[position++];
      if (quote !== '"' && quote !== "'") invalidXml();
      const end = xml.indexOf(quote, position);
      if (end < 0) invalidXml();
      const raw = xml.slice(position, end);
      if (raw.includes('<')) invalidXml();
      if (attribute === 'xmlns' || attribute.startsWith('xmlns:')) {
        if (raw.length > MAX_NAMESPACE_LENGTH) {
          xmlLimit(`The KML exceeds the limit of ${MAX_NAMESPACE_LENGTH} characters per XML namespace declaration.`);
        }
        attributes.set(attribute, raw.replace(/\r\n|[\t\r\n]/g, ' ').replace(REFERENCE, decodeReference));
      } else {
        validateReferences(raw);
        attributes.set(attribute, visitor ? raw : undefined);
      }
      position = end + 1;
    }

    for (const [attribute, uri] of attributes) {
      if (attribute !== 'xmlns' && !attribute.startsWith('xmlns:')) continue;
      const prefix = attribute === 'xmlns' ? '' : attribute.slice(6);
      if (prefix === 'xmlns' || uri === XMLNS_NAMESPACE || (prefix && !uri)
        || (prefix === 'xml') !== (uri === XML_NAMESPACE)) invalidXml();
      previousNamespaces.set(prefix, namespaces.get(prefix));
      namespaces.set(prefix, uri);
    }

    const [prefix, localName] = splitName(name);
    const uri = namespaces.get(prefix);
    if (uri === undefined) invalidXml();
    if (uri === XINCLUDE_NAMESPACE) unsafeXml();
    if (!elements.length) {
      if (rootSeen || localName !== 'kml' || !KML_NAMESPACES.has(uri)) invalidXml();
      rootSeen = true;
    }

    // Compare expanded names without copying the namespace URI for each attribute.
    const namesByNamespace = new Map();
    for (const attribute of attributes.keys()) {
      const [attributePrefix, attributeName] = splitName(attribute);
      if (attribute === 'xmlns' || attributePrefix === 'xmlns') continue;
      const attributeUri = attributePrefix ? namespaces.get(attributePrefix) : '';
      if (attributeUri === undefined) invalidXml();
      let names = namesByNamespace.get(attributeUri);
      if (!names) {
        names = new Set();
        namesByNamespace.set(attributeUri, names);
      }
      if (names.has(attributeName)) invalidXml();
      names.add(attributeName);
    }

    if (visitor) {
      const fieldName = attributes.get('name')?.replace(/\r\n|[\t\r\n]/g, ' ').replace(REFERENCE, decodeReference);
      visitor.openElement(localName, uri, fieldName);
    }
    elements.push({ name, previousNamespaces });
    if (xml[position] === '/') {
      closeElement();
      position += 2;
    } else {
      position++;
    }
  }

  read(DECLARATION);
  while (position < xml.length) {
    if (xml[position] !== '<') {
      const end = xml.indexOf('<', position);
      const value = xml.slice(position, end < 0 ? xml.length : end);
      if (elements.length) {
        if (value.includes(']]>')) invalidXml();
        validateReferences(value);
        if (visitor?.readsText()) visitor.text(value.replace(/\r\n?/g, '\n').replace(REFERENCE, decodeReference));
      } else if (/[^ \t\r\n]/.test(value)) {
        invalidXml();
      }
      position += value.length;
    } else if (xml.startsWith('<!--', position)) {
      const comment = skipSection(4, '-->');
      if (comment.includes('--') || comment.endsWith('-')) invalidXml();
    } else if (xml.startsWith('<![CDATA[', position)) {
      if (!elements.length) invalidXml();
      const value = skipSection(9, ']]>');
      if (visitor?.readsText()) visitor.text(value.replace(/\r\n?/g, '\n'));
    } else if (xml.startsWith('<!', position) || xml.startsWith('<?', position)) {
      unsafeXml();
    } else if (xml.startsWith('</', position)) {
      position += 2;
      if (readName() !== elements.at(-1)?.name) invalidXml();
      read(SPACE);
      if (xml[position++] !== '>') invalidXml();
      closeElement();
    } else {
      position++;
      readStartTag();
    }
  }
  if (!rootSeen || elements.length) invalidXml();
}
