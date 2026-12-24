# transparency-checker

A web page that counts transparent pixels in PNG and static WebP files. It runs in the browser, in one HTML file with no dependencies. Images are not uploaded.

Live page: https://transparency-checker.pages.dev/

## What it reports

- Fully transparent (alpha 0), partly transparent (1 to 254) and opaque (255) pixels
- Lowest alpha and the visible area
- A hint when a gray checkerboard may be painted into the image
- A hint when a cutout may have a pale edge
- A CSV with one row per file for the first 1,040 files, and one last row that gives the number of the rest. Up to 20 images are checked at a time. Among those 1,040, a file that was not checked gets a row that says why. The page lists 40 files, and the CSV names up to 1,000 more.

The counts are exact for the 8-bit image that your browser decodes. The two hints are guesses, so check the preview.

## Run it

Download `dist/index.html` and open it. To build it yourself:

```
node build.mjs
```

## Test it

```
npm install
npx playwright install chromium firefox webkit
python3 tests/make_fixtures.py      # needs numpy and Pillow; writes about 90 MB
npm test                            # unit tests
node tests/browser.mjs chromium     # or firefox, webkit
node tests/speed.mjs batch
```

`make_fixtures.py` writes the expected numbers for each image from the source pixels. The browser tests compare the page with those numbers.
The color profile images use profiles that ship with macOS, so run the script on a Mac.

## How it works

1. `src/core.js` reads the file structure and compares every PNG chunk with its checksum. It rejects animated files and files with a damaged structure, and removes the rotation tag so the browser cannot apply it. The page then turns the image once itself.
2. `src/engine.js` unpacks the PNG data once and checks its length and row filters. Some browsers show a damaged PNG as an empty image, which would look fully transparent.
3. The browser decodes the image. The page reads it back in strips and counts alpha values in a worker.
4. A worker that crashes, or gives no answer within 20 seconds, is replaced. The other images continue.

## Known limits

- 16-bit files are reduced to 8 bits before counting.
- For WebP, the page checks the file structure itself (chunk sizes, the image header, animation). Damage inside the image data is only found if the browser reports it. The page first opens two small damaged WebP files. If the browser opens one of them without an error, all its WebP results are marked "not verified", because their counts may be wrong. A browser that rejects both can still miss other damage. In our tests, WebP results got this mark in WebKit 27.2, and not in Chromium 161 or Firefox 162.
- The 20-second stop needs Web Workers. Without them the page can freeze.
- The CSV was opened in LibreOffice only, not in Excel or Numbers.
- Not tested on a real phone.

## Report a wrong result

Open an issue with the page version, your browser and the kind of image. You do not need to attach the image.

MIT license. Built by Ethan Chen, Pix2AI Labs, the team behind [image2ai](https://image2ai.cloud/).
