import { validateKmlXml as validateXml } from '../../shared/kml-xml.js';
import { KmlImportError } from './kmlImportError.js';

export function validateKmlXml(xml) {
  try {
    validateXml(xml);
  } catch (error) {
    if (error.code === 'INVALID_KML' || error.code === 'UNSAFE_XML' || error.code === 'KML_TOO_COMPLEX') {
      throw new KmlImportError(400, error.code, error.message);
    }
    throw error;
  }
}
