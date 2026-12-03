export class KmlImportError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function unauthorizedImport() {
  return new KmlImportError(401, 'UNAUTHORIZED', 'A valid integration credential or browser form token is required.');
}
