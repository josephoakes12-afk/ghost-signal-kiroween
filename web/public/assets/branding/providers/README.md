# Official provider sign-in artwork

Retrieved 10 November 2026. These are provider-owned brand assets used only for their corresponding sign-in controls; they are not original Ghost Signal artwork or included under the project's original-artwork attribution. Follow the providers' current branding terms when changing them.

## Google

- Local: `google-signin-dark@4x.png` (720×160px; native design 180×40px).
- Source: [Google's current branding guidelines](https://developers.google.com/identity/branding-guidelines), [official pre-approved asset ZIP](https://developers.google.com/static/identity/images/signin-assets.zip).
- Original entry: `Android + Web/PNG @4x/Dark/Theme=Dark, Show text=Yes, Shape=Pill, Platform=Android+Web@4x.png`.
- SHA-256: `1aa891e26e1d9ff7ad15e7e56874f3e15daa3e85c74c674fa763badc37417b55`.
- Copied byte-for-byte, without editing. Its gradient logo, Google Sans lettering, border and dark fill are baked into the approved image. Display preserves its aspect ratio at 198×44px; accessible text matches **Sign in with Google**. No Google font is installed or fetched.

## Apple

- Local: `apple-signin-logo-black.svg` (24×44px).
- Source: [Apple Design Resources](https://developer.apple.com/design/resources/), [official logo DMG](https://devimages-cdn.apple.com/design/resources/download/Logo-Sign-in-with-Apple.dmg), [Sign in with Apple guidance](https://developer.apple.com/design/human-interface-guidelines/sign-in-with-apple/).
- Original entry: `Logo-Sign-in-with-Apple/Sign in with Apple - Left Aligned/SVG/Logo - SIWA - Left-aligned - Black - Small.svg`.
- SHA-256: `c94282c5541e24cab648a26d38c2fb072a3e767b8ffe13c5407feda6090a76ce`.
- Copied byte-for-byte, without cropping or changing its built-in padding. Used at native 24×44px in a white 198×44px control with black **Sign in with Apple** text, 19px system font. Apple's current guidance recommends white buttons on dark backgrounds and a title size about 43% of button height.

The source bundles and temporary archive tools stay in ignored `work/provider-branding/`; only the two used public assets and this provenance note are delivered. No external brand asset, SDK, font or image request is made at runtime.
