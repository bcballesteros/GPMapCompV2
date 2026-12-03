# External KML Import API

An authorized integration can submit one UTF-8 KML document to Express. The API holds the dataset in memory and issues a reusable temporary URL such as `https://maps.example.org/GPMapCompV2/#import=TOKEN`. Opening the URL loads the dataset into Map Composer and zooms to the new layer.

## Deployment

Serve the public Map Composer page and `/api/import/kml` routes over HTTPS on the same origin. The GitHub Pages build serves static assets and needs a deployment that can route these API paths to Express. Enforce HTTPS at the public listener or reverse proxy and restrict network access to the Express listener. Express derives the link origin from configuration and can accept the proxy's local HTTP connection without consulting request headers for the public scheme or host. Configure the proxy to cap request sizes, set connection and request timeouts, and rate-limit clients. Keep caching disabled for import API routes. Exclude request and response bodies, the `Authorization` header, and the redirect `Location` header from proxy, application, and monitoring logs. Keep import links and form grants private. URL fragments stay out of HTTP requests to the Map Composer page. Anyone holding the original import link can redeem it until expiry.

Set `KML_IMPORT_ENABLED=true`, `KML_IMPORT_APP_ORIGIN` to the public HTTPS origin, and `KML_IMPORT_API_KEY` to a randomly generated 32-byte base64url secret. Generate the key on a trusted machine with `node -p "require('node:crypto').randomBytes(32).toString('base64url')"`. Keep it in the API server's environment and the integrator's server-side secret store. The origin accepts an optional trailing slash and the server supplies `/GPMapCompV2/`. Import routes return `404` by default or `503 IMPORT_UNAVAILABLE` when enabled with invalid settings. Share and health are available in either case.

Run a single import API process and route submission, grant issuance, and redemption to that process. Restarting it clears pending datasets and grants. The application sets no CORS headers. Cross-origin browser integrations use ordinary form navigation with a grant issued by their server.

### NAMRIA intranet training

For the HTTP demonstration, configure Express with the following settings and a dedicated API key for the training session in its server-side environment.

```dotenv
KML_IMPORT_ENABLED=true
KML_IMPORT_ALLOW_INSECURE_HTTP=true
KML_IMPORT_APP_ORIGIN=http://192.168.8.87:5173
```

`KML_IMPORT_ALLOW_INSECURE_HTTP` is false by default. When explicitly set to `true`, it permits an HTTP origin with an RFC 1918 IPv4 address, an IPv4 or IPv6 loopback address, `localhost`, or an IPv6 unique-local address. Public addresses and other DNS names are rejected for HTTP. A configured HTTPS origin works with either setting.

1. Run Express on the training server on port 3000 and restrict direct access to that port to the host. For training with the existing Vite development proxy, run `npm run dev -- --host 192.168.8.87 --port 5173 --strictPort` on the server. Restrict port 5173 to the training network. Vite serves `/GPMapCompV2/` and proxies root-relative `/api/...` requests to `http://localhost:3000`.
2. Use a synthetic or public KML dataset. Submit it from a trusted shell or server-side integration on the same machine, with the bearer key in that process's environment. For the examples below, use `API=http://127.0.0.1:3000/api/import/kml`. The response points to the configured intranet origin on port 5173. Keep the key out of browser code and share the temporary link only with the intended trainees.
3. Open the returned `importUrl` in a new browser tab on the training network. Wait for **External KML Imported**, confirm that the layer appears in Layers, and check that the view fits the dataset. Open the original URL in a second new tab before it expires to demonstrate link reuse.
4. Remove the training key and disable the HTTP opt-in after the session.

HTTP provides no transport confidentiality or integrity. Anyone able to observe or modify traffic can read or alter KML and capture or replay import tokens. Browser form grants also travel in cleartext over HTTP and can be stolen before use. A party who can modify the page response can run their own code in the page, bypassing its client-side safeguards. Use local server-side authenticated submissions for training so the bearer key stays off the training network. Use HTTPS for ordinary deployments and sensitive datasets.

## Limits

| Environment variable | Default | Maximum |
| --- | ---: | ---: |
| `KML_IMPORT_TTL_SECONDS` | 900 (15 minutes) | 3,600 |
| `KML_IMPORT_FORM_TOKEN_TTL_SECONDS` | 120 (2 minutes) | 300 |
| `KML_IMPORT_MAX_BYTES` | 20 MiB per KML document | 32 MiB |
| `KML_IMPORT_MAX_STORED_BYTES` | 128 MiB of stored UTF-8 KML | 256 MiB |
| `KML_IMPORT_MAX_OUTSTANDING` | 16 datasets | 256 |
| `KML_IMPORT_MAX_FORM_TOKENS` | 64 grants | 1,024 |
| `KML_IMPORT_MAX_IN_FLIGHT` | 2 submissions and 2 redemptions at a time | 4 each |
| `KML_IMPORT_SUBMISSIONS_PER_MINUTE` | 60 | 600 |
| `KML_IMPORT_REDEMPTIONS_PER_MINUTE` | 120 | 1,200 |
| `KML_IMPORT_FORM_TOKENS_PER_MINUTE` | 30 | 600 |

Limits take positive integers. Byte settings use bytes, and the per-dataset limit must fit within the aggregate storage limit. The byte and entry caps bound retained data and metadata separately. Expired entries are rejected immediately and swept every 30 seconds while the store has entries. Full capacity returns `503` with `Retry-After`. Rate limits count attempts in independent process-wide minute windows, including failures. Rate and concurrency limits return `429` with `Retry-After`. In-body form grants and redemption tokens can only be checked after their request bodies arrive. Unauthenticated traffic can therefore consume the shared rate budget and occupy those in-flight slots. Use per-client limits and slow-request protection at the public listener to protect legitimate imports.

The raw upload body is limited to `KML_IMPORT_MAX_BYTES`, multipart to that limit plus 8 KiB, and URL-encoded forms to three times the limit plus 4 KiB for form field overhead. At the defaults those are 20 MiB, 20 MiB + 8 KiB, and 60 MiB + 4 KiB. Oversized declared lengths are rejected before allocating a body buffer. Chunked requests are bounded as bytes arrive. The decoded KML limit applies to all formats. URL-encoded uploads decode directly to bytes after measuring the field. Prefer raw or multipart for large files to avoid percent-encoding overhead. Redemption accepts at most 1 KiB of JSON. Uploads and downloads have a 15-second request deadline, and synchronous XML validation can delay timer callbacks.

The backend validates XML 1.0 structure with a `kml` root in a recognized KML namespace or with no namespace. The validator scans text without building a DOM or resolving resources. It accepts UTF-8, built-in XML entities, and numeric character references, and rejects DTDs, processing instructions other than the XML declaration, and XInclude. KML styles, descriptions, and links remain untrusted dataset content. The API performs structural validation and skips KML schema validation.

| Complexity check | Limit and enforcement |
| --- | --- |
| XML depth | 128 levels including the root, in `shared/kml-xml.js` on the server and in the browser |
| Attributes | 128 per element including namespace declarations in the shared validator |
| Namespace declaration values | 4,096 UTF-16 code units before entity decoding in the shared validator |
| Other XML text and attribute values | Bounded by the dataset byte cap on submission, with no separate per-value limit in the shared validator |
| Total XML elements | 400,000 start tags, including discarded elements, in `src/services/external-kml-safety.js` through the shared validator. The API uses the dataset byte cap. |
| Features | 50,000 retained `Placemark` elements in `external-kml-safety.js` |
| Geometry | 500,000 retained coordinate tuples across the dataset, including `gx:coord`, in `external-kml-safety.js`. Geometry parts and rings are bounded by the XML element and depth limits. There is no separate per-geometry, per-ring, or topology check. |
| Coordinate values | Longitude −180 to 180, latitude −90 to 90, and finite altitude when supplied. Numeric components allow up to 32 digits in each mantissa part and up to 3 exponent digits. |
| Retained text and attributes | 4,096 UTF-16 code units per non-coordinate text element. Extended-data keys must be 1–128 UTF-16 code units and pass the reserved-name and control-character filter. The browser truncates excess text and drops disallowed keys. |

The byte and complexity limits are independent. A compact document can exceed a browser complexity limit before reaching 20 MiB. The API returns `400 KML_TOO_COMPLEX` for shared XML limits. Automatic import names the exceeded browser limit and stops before adding the layer. Manual uploads use their existing path.

The 128 MiB capacity accounts for retained dataset bytes. Budget additional process memory for concurrent upload bodies, UTF-8 decoding and XML validation, buffer growth on chunked uploads, and in-progress responses. The server streams escaped JSON in 64 KiB input chunks with backpressure. Escaping can nearly double the KML bytes on the wire. The browser caps the JSON response at 64 MiB + 1 KiB and decoded KML at 32 MiB to cover the maximum configurable dataset size. It buffers and parses the response before import. A proxy that buffers request or response bodies needs its own memory budget.

A Windows loopback benchmark on Node 22 using synthetic polygon KML measured peak Express process RSS of 146 MiB for one 20 MiB raw upload and retrieval, 166 MiB for multipart, and 209 MiB for a fully percent-encoded form. With 128 MiB retained, two maximum-size chunked URL-encoded submissions and two simultaneous retrievals peaked at 405 MiB. These measurements exclude Vite and simultaneous Share workloads. On a constrained host, lower the per-file and aggregate limits and set `KML_IMPORT_MAX_IN_FLIGHT=1`. Measure the combined workload before raising the defaults.

The Phase K4 Chrome loopback benchmark imported 20,970,871 bytes containing 25,450 line features and 305,400 coordinate tuples. Retrieval through layer registration took 938 ms, including a 662 ms main-thread task, with 98 MiB of measured renderer JavaScript heap after import. These figures describe that fixture and machine. Denser KML can reach the browser caps with fewer bytes, and synchronous parsing can interrupt interaction on slower devices.

## Request and response contracts

All import responses set `Cache-Control: no-store`. API errors return `{"success":false,"error":{"code":"...","message":"..."}}`.

| Method and path | Request | Success |
| --- | --- | --- |
| `POST /api/import/kml` | Bearer key and one supported upload body | `201 {"success":true,"importUrl":"https://…/GPMapCompV2/#import=TOKEN","expiresIn":900}` |
| `POST /api/import/kml/form-token` | Bearer key and empty body | `201 {"success":true,"formToken":"GRANT","expiresIn":120}` |
| `POST /api/import/kml` | Browser multipart or URL-encoded form with `formToken` and one dataset | `303 See Other` with the import URL in `Location` |
| `POST /api/import/kml/redeem` | `application/json` body `{"token":"TOKEN"}` | `200 {"success":true,"filename":"map.kml","kml":"<kml>…</kml>"}` |

Raw uploads use `application/vnd.google-earth.kml+xml`, `application/xml`, or `text/xml`. The default filename is `import.kml`. Multipart uploads use one `file` file field and, for a browser grant, one `formToken` field. URL-encoded forms use one `kml` text field, an optional `filename`, and, for a browser grant, one `formToken` field. Filename metadata is reduced to a safe `.kml` basename. Bodies use identity encoding. The API returns `400` for malformed requests or KML, `401` for missing or invalid authorization, `413` for size violations, and `415` for unsupported media types, charsets, or compression.

Browser grants are random, short-lived capabilities issued to an authorized server. Deliver each grant as a hidden field on a form served over HTTPS in a private, uncacheable response. A grant authorizes one accepted import and is consumed when the API stores that import. The bearer key stays on the integrating server.

Each import token is a separate 256-bit random credential. The same token can retrieve the dataset repeatedly until the expiration set at submission, including after an interrupted download. Retrieval leaves the dataset and its original expiration in place. A request admitted before expiration can finish sending its response. A malformed token returns `400 INVALID_REQUEST`. An unknown or expired token returns `410 IMPORT_GONE`. Redemption responses may use chunked transfer encoding and retain the JSON structure shown above.

## Integration examples

Run these server-side examples with `KML_IMPORT_API_KEY` in the integrator's environment.

```sh
API=https://maps.example.org/api/import/kml

# Raw KML
curl -fsS "$API" -H "Authorization: Bearer $KML_IMPORT_API_KEY" \
  -H 'Content-Type: application/vnd.google-earth.kml+xml' --data-binary @district.kml

# Multipart file upload
curl -fsS "$API" -H "Authorization: Bearer $KML_IMPORT_API_KEY" \
  -F 'file=@district.kml'

# URL-encoded API submission
curl -fsS "$API" -H "Authorization: Bearer $KML_IMPORT_API_KEY" \
  --data-urlencode 'kml@district.kml' --data-urlencode 'filename=district.kml'

# Issue a browser form grant from the integrating server
curl -fsS -X POST "$API/form-token" -H "Authorization: Bearer $KML_IMPORT_API_KEY"

# Redeem the token taken from the import URL fragment
curl -fsS "$API/redeem" -H 'Content-Type: application/json' \
  --data "{\"token\":\"$IMPORT_TOKEN\"}"
```

Render the grant returned by `/form-token` into the hidden field on the integrating server.

```html
<form method="post" enctype="multipart/form-data" action="https://maps.example.org/api/import/kml">
  <input type="hidden" name="formToken" value="SERVER_ISSUED_GRANT">
  <label>KML file <input type="file" name="file" accept=".kml" required></label>
  <button type="submit">Open in Map Composer</button>
</form>
```

## Automatic import in Map Composer

At startup, Map Composer removes the import token from the address bar and redeems it once through the same-origin API. The imported layer uses the same projection, layer styling, legends, and navigation as a manual KML upload. After a transient network or server failure, Map Composer can retry once. It honors `Retry-After` and asks the user to reopen the original link when the requested wait exceeds 60 seconds. Refreshing the cleaned URL starts a fresh workspace.

Automatic import strips linked styles, custom icons, network links, overlays, and resource-bearing attributes. Descriptions and retained attribute values are plain text. The attribute table displays up to 100,000 cells for an external KML layer, counting rows × distinct columns, including empty cells. Layers above this display limit can still be imported and viewed on the map. The limit bounds table markup and DOM growth for datasets with many differently named fields.

### Local demonstration

Use the [PowerShell demonstration](#powershell-demonstration) or the server-side examples above. To demonstrate form navigation, serve the example form on the integrating host, set its action to the Map Composer origin's `/api/import/kml`, and populate `formToken` with a freshly issued grant. Select the fixture and submit the form. The browser follows the `303` to Map Composer and loads the layer.

#### PowerShell demonstration

In the first PowerShell window, run from the repository root. Use a dedicated local key in the process environment.

```powershell
$env:PORT = '3000'
$env:KML_IMPORT_ENABLED = 'true'
$env:KML_IMPORT_ALLOW_INSECURE_HTTP = 'true'
$env:KML_IMPORT_APP_ORIGIN = 'http://127.0.0.1:5173'
$env:KML_IMPORT_API_KEY = node -p "require('node:crypto').randomBytes(32).toString('base64url')"
npm run server
```

In a second PowerShell window, run `npm run dev -- --host 127.0.0.1 --port 5173 --strictPort` from the repository root. In a third PowerShell window, set `KML_IMPORT_API_KEY` to the same dedicated key in that process and submit a synthetic point.

```powershell
$fixture = Join-Path $env:TEMP 'composer-kml-demo.kml'
'<kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><name>Training Point</name><Point><coordinates>121,14.5,0</coordinates></Point></Placemark></kml>' |
    Set-Content -Encoding ascii -LiteralPath $fixture
$result = curl.exe -fsS 'http://127.0.0.1:5173/api/import/kml' `
    -H "Authorization: Bearer $env:KML_IMPORT_API_KEY" -F "file=@$fixture" | ConvertFrom-Json
Start-Process $result.importUrl
```

Confirm **External KML Imported**, the **Composer Kml Demo** layer, and a zoom to the point. Open the same URL in a fresh tab to confirm reuse, or upload the fixture through **Add Geospatial Data → Upload Dataset → KML** to compare the manual workflow.
