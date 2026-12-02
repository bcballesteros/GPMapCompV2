# GeoTIFF import

## Local files

Open **Add GeoTIFF** in Tools & Properties, or choose **GeoTIFF** under Add Geospatial Data. Select a local `.tif` or `.tiff` file. The picker lists its size, dimensions, CRS, and internal overview count when available. **Upload** becomes available after validation. It adds the raster and zooms to its geographic extent.

Use the Layers panel to set visibility or opacity, rename, zoom, and remove the layer. On desktop, drag its handle to change its position in the layer stack. Export and Share rasterize visible raster layers in their stack position together with the rest of the composition. Only Share sends the rendered output to the existing Share service.

## Remote COG URLs (deferred)

Remote COG import is implemented and disabled for this release pending endpoint qualification and manual acceptance. `REMOTE_COG_ENABLED` in `src/config/constants.js` controls exposure and selects the corresponding browser test path. Set it to `true` in a qualification build to run the retained remote workflow and tests.

When enabled, **Remote COG URL** in Add Geospatial Data validates a final HTTPS URL before **Add Layer** becomes available. Remote rasters use the same layer controls, device limits and Export/Share renderer as local GeoTIFFs. Editing the URL, changing import type, switching tabs or closing the dialog cancels the check. Hiding or removing a layer cancels reads that have no other consumer. An Export or Share render already using the layer can finish with its own copy of the view.

The host must return `206 Partial Content` for a single `Range: bytes=start-end` GET, with the exact requested bounds and a known total in `Content-Range`. Cross-origin hosts must allow the application origin via `Access-Control-Allow-Origin` and expose `Content-Range`. Expose `ETag` when available and `Retry-After` for rate-limit responses. Serve the TIFF bytes directly, with identity HTTP content encoding and a trusted HTTPS certificate. If the server sends `Content-Encoding`, expose that header as well. Use the final URL because redirects are rejected. If the host supplies CORS-visible `ETag` or `Last-Modified`, subsequent reads must return the same validator. Use an immutable or versioned object URL when no validator is visible. Any hosting content security policy must also allow the endpoint in `connect-src`.

The initial request asks for eight bytes and rejects full responses at the headers. The worker checks the TIFF profile and block index within the metadata budget before allowing registration. Use an optimized classic TIFF with every image tiled and its image directories before the pixel data. Large scenes require compatible internal overviews. The reader reuses overlapping header reads, requests stored tiles on demand and shares decoded tiles between the live map and outputs. A sequence of views can eventually request every tile. Remote strip preparation is unavailable.

Public and time-limited signed HTTPS links can work with these settings. Requests omit cookies and referrers. The URL stays in the form and raster reader for the session and is excluded from layer names, browser storage and Share requests. Use a fresh link if access expires. Each range has an eight-second timeout, within the existing 15-second worker read deadline. Rate limiting or temporary server unavailability pauses new requests from that raster reader using the exposed `Retry-After` value or a 30-second default. Wait before checking or adding the layer again.

### Google Drive

Drive import is unavailable in this release. The Batch E1 public control returned an HTML viewer, `403` from the `/uc` download URL, and `403` from the Drive API media GET without authorization. Repeating the public probe confirmed those results. The direct `drive.usercontent.google.com` host returned `206` for the same five-byte control and omitted `Content-Range` from its CORS-exposed headers. The API preflight allowed `Authorization` and `Range`. A successful authenticated media response and browser-visible range headers still need verification.

An integration requires a Google Cloud project with the Drive API enabled and OAuth consent and client configuration for the app's deployed origin. Use an approved content-read scope, preferably per-file `drive.file` for files opened or selected through the app. The user must be able to download the file (`capabilities.canDownload`). Carry the resource key when Google requires it for a link-shared file. Verify `files.get?alt=media` with several distant ranges against a non-sensitive classic COG from the deployed browser origin. Confirm exact `206` bodies, CORS-visible `Content-Range`, revision consistency, redirects, owner restrictions, token expiry and quotas. If those browser checks fail, any backend integration would need authenticated, file-scoped Drive access and a bounded range service. [Google Drive downloads](https://developers.google.com/workspace/drive/api/guides/manage-downloads) · [Drive OAuth scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [Drive resource keys](https://developers.google.com/workspace/drive/api/guides/resource-keys)

## Compatibility

| Property | Supported profile |
| --- | --- |
| Container | Classic TIFF with embedded GeoTIFF metadata, including compatible local COGs |
| Samples | Unsigned 8-bit grayscale (BlackIsZero or WhiteIsZero), interleaved RGB, or RGBA tagged with unassociated (straight) or associated (premultiplied) alpha |
| Compression | None, LZW, Deflate and legacy TIFF Deflate tags. LZW and Deflate accept no predictor or the horizontal differencing predictor. |
| Georeferencing | North-up pixel-is-area bounds, using a pixel scale and upper-left tie point or a north-up affine matrix. Pixel width and height may differ by up to 2× in source CRS units. |
| Coordinate reference systems | EPSG:4326, EPSG:3857, WGS 84 UTM EPSG:32601–32660 and EPSG:32701–32760, and the native PRS92 / UTM Zone 51N profile below. The raster must fall within the Web Mercator map area. |
| Storage | Bounded strips or internal tiles. A pyramid uses tiled, reduced-resolution image directories ordered from finest to coarsest and aligned to the base image, with matching CRS and alpha mode. |
| Transparency | RGB and RGBA NoData compares all three stored color channels before alpha conversion. Other RGBA pixels use the declared alpha band. Associated alpha is converted to straight RGBA per tile, with transparent black for zero alpha. |

**Native PRS92 / UTM Zone 51N** uses Clarke 1866, metre units, and the EPSG:15708 datum transformation within its recorded Philippines bounds. The GeoTIFF must identify PRS92 through its embedded GeoKeys and specify UTM Zone 51N through projection code 16051 or the full matching Transverse Mercator parameters. Philippine Transverse Mercator zones such as EPSG:3124 use a different grid and are outside this profile. Files with incomplete or contradictory GeoKeys require correction or reprojection in a GIS.

Use 256 or 512 pixel tiles when preparing imagery. For a raster larger than the no-overview limit, build a tiled internal pyramid whose coarsest level is at most 1,024 pixels on the longest side. Keep the same coverage and sample layout at every level.

### Direct preparation for large PRS92 strip TIFFs

Browsers that do not expose `deviceMemory` remain conservative by default. For a qualified workstation deployment only, build with `VITE_GEOTIFF_PREPARE_UNKNOWN_MEMORY=true` to enable the existing bounded preparation profile when memory is unavailable. Leave it unset or false elsewhere. This does not assert a RAM amount or guarantee capacity; admins must qualify the workstation and browser, and the existing preparation storage, working-memory, timeout and cancellation limits still apply. Reported memory below 8 GiB never qualifies, and mobile/touch devices remain excluded. HTTPS is preferred where available because browsers may expose more device capability information in a secure context.

On a recognized non-touch desktop where the browser reports at least 8 GiB through `deviceMemory` and provides compression streams, the picker can prepare a narrowly scoped strip TIFF such as the original 13,600 × 20,200 ELUM. Use **Upload** to start preparation. The picker shows progress. Clear the selected file or close the modal to cancel. The layer appears after preparation completes and fits to the original extent.

This profile accepts one north-up, classic PRS92 / UTM Zone 51N image with unsigned interleaved 8-bit RGBA, associated alpha, standard LZW without a predictor, and no separate NoData value. It allows up to 32 MiB encoded, 16,384 pixels wide, 24,576 pixels high and 280 million base pixels. It allows up to 4,096 strips with at most eight rows, 64 KiB encoded and 512 KiB decoded per strip. The regular desktop and constrained-device limits still apply to other profiles, including tiled TIFFs and COGs.

The worker reads each strip once into a fixed-size buffer. It creates losslessly compressed 256-pixel tiles at native resolution and nearest-neighbor overviews down to 1,024 pixels or less. It preserves the original CRS and extent, uses the same associated-alpha conversion as normal TIFF rendering, and leaves the source file unchanged. Preparation allows up to 64 MiB for compressed tiles and about 32 MiB for working tile bands, plus individual strip and compression buffers. It can run for up to 60 seconds. The page allows one prepared dataset at a time, including while a hidden layer or Export or Share still owns it. Temporary tiles stay in the worker's memory and are released when preparation is canceled or the last owner releases the dataset. Exceeding a limit stops the import with guidance to use a tiled pyramid or a clipped file.

BigTIFF, JPEG-in-TIFF, other codecs, internal mask IFDs, separate sample planes, pixel-is-point data, rotated or skewed affine transforms, sidecars, SubIFDs, multiple pages, sparse blocks, and arbitrary or unknown CRSs are unsupported. Re-export imagery with a supported CRS and profile in a GIS if the picker rejects it. Elevation and multispectral display are outside this profile.

## Provisional device limits

| Limit | Recognizable non-touch desktop | Constrained or unrecognized device |
| --- | ---: | ---: |
| Encoded file | 512 MiB | 128 MiB |
| Width or height | 32,768 px | 16,384 px |
| Base pixels | 256 million | 64 million |
| Base pixels without a sufficiently coarse internal overview | 32 million | 16 million |
| Base decoded bytes without a sufficiently coarse internal overview | 128 MiB | 64 MiB |
| Stored tile axis | 512 px | 512 px |
| Encoded or estimated decoded bytes per stored strip or tile | 4 MiB | 2 MiB |
| TIFF metadata reads and image directories | 4 MiB / 16 | 2 MiB / 12 |
| Concurrent raster tile reads | 4 | 2 |
| Visible tile entries per raster frame | 256 | 128 |
| Estimated RGBA texture bytes per raster frame | 64 MiB | 32 MiB |
| Visible managed raster layers | 2 | 1 |

These limits are admission and scheduling safeguards. A highly compressed file can still need substantial decoding memory, and the GPU also needs space for reprojection, textures, and output canvases. A raster that passes validation can exceed a particular browser or device's available resources. Hide other rasters, use smaller tiled scenes with overviews, or clip and resample the scene in a GIS if rendering is slow or fails.

## If validation fails

- If large strip preparation is unavailable because memory is not reported, use a qualified HTTPS browser or enable `VITE_GEOTIFF_PREPARE_UNKNOWN_MEMORY=true` only for an approved workstation deployment.

- For a base pixel or axis limit, clip the area or resample to a coarser resolution first. The base-image limits apply to tiled TIFFs and COGs with overviews. The full-resolution ELUM COG has 274,720,000 pixels, above the 256,000,000 desktop cap for tiled imagery.
- For a missing or insufficient overview, make a tiled GeoTIFF or COG and build internal overviews down to 1,024 pixels or less on the longest side. Use the application's base-image limits to decide whether to clip or resample first.
- For a CRS or format message, check the embedded CRS and TIFF profile in a GIS. If reprojecting PRS92 to WGS 84, use a verified datum transformation. For damaged or incomplete data, obtain a fresh copy or re-export it.
- If the browser cannot read the file, copy or download it to a local folder and reselect it. For a read timeout, try a local copy or smaller tiled raster with internal overviews.
- If the reader or a module fails to start, reload the application. If the failure recurs, check Console and Network for failed JavaScript requests. Reader diagnostics report the phase, error code, worker asset URL when available, request ID when assigned, and available browser or worker exception details.

## Implementation and verification

- The worker validates metadata using Blob slices or bounded HTTP range reads and decodes one needed storage block at a time. Live and detached renderers share in-flight requests and normalized RGBA tiles for each dataset. A page-wide least-recently-used cache retains up to 24 MiB on desktop or 8 MiB on constrained devices. The shared queue charges estimated encoded and expanded block bytes and RGBA output bytes. Each consumer can cancel independently. Releasing the last dataset owner terminates its worker and evicts its cached tiles.
- OpenLayers uses the admitted extent and overview levels directly. The texture cache targets 16 entries per renderer and protects the current frame during eviction. Live and detached renderers share a projected tile budget of 256 MiB on desktop or 96 MiB on constrained devices, counting CPU arrays and estimated textures. The budget gives live rendering priority and keeps at least 32 MiB or 16 MiB available for live frames while output is active.
- The shared reprojection scratch context is released after every 8 MiB of processed projected RGBA on desktop or 4 MiB on constrained devices. It is also released after detached rendering or when the last live raster frame is released. The rendered tiles remain in their own renderer caches.
- Export and Share serialize detached rendering, composition and encoding. They wait for a complete frame before capturing WebGL and canvas layers together. Raster output checks estimated WebGL surfaces, capture and composition canvases, and retained raster preview canvases against a shared 384 MiB desktop or 256 MiB constrained surface budget. The renderer releases its ownership when done, even if the live layer was removed during output. Preview canvases are released on replacement and modal close.
- These byte budgets estimate application-controlled resources. Decoder scratch, reprojection intermediates, and browser and GPU allocations can raise actual memory above the estimates.
- `geotiff` is declared directly at the same version already locked through OpenLayers because the admission and worker code import its TIFF reader and decoders. Vite emits ES modules for the worker's decoder chunks.

The focused regression commands are `node --test tests/geotiff.test.js` and, after `npm run build`, `$env:TEST_GEOTIFF_BROWSER='1'; node --test tests/geotiff.browser.test.js` in PowerShell. The browser tests intercept Share requests and cover development and production builds. With remote COG enabled, they serve the existing COG fixture through a loopback TLS range server and record requests and bytes. The harness generates a temporary test certificate using OpenSSL from `PATH`, the Git for Windows installation, or `OPENSSL_PATH`. Batch E2.2 review fixtures and GDAL/PROJ controls are local under `.ai/reviews/batch-e/`. Browser emulation covers constrained-device layout and policy. Physical-device capacity and larger tiled rasters require separate acceptance.
