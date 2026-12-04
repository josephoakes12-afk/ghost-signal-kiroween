Private build-time font copies for Ghost Signal social-preview PNGs.

instrument-serif.ttf and space-grotesk.ttf were losslessly decompressed from
the existing local WOFF2 files under web/public/assets/fonts using fontTools
4.64.0 (font.flavor = None). No glyph, design, name or licence changes.
These TTF copies are used only by scripts/build-share-images.ts; they are not
copied into the public static directory or included in API runtime bundles.

Original upstream provenance is retained in web/public/assets/fonts/README.txt.
SIL Open Font License 1.1 notices are copied alongside these TTFs and remain in:
web/public/assets/fonts/instrument-serif-OFL.txt
web/public/assets/fonts/space-grotesk-OFL.txt

The build-time renderer is pinned @resvg/resvg-js 2.6.2 (devDependency).
