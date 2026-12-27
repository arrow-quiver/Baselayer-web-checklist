# Style gallery (source of truth for this addition)
In "Look and feel" the client sees sample websites, taps the ones he likes, and can add links of his own, so BaseLayer can match what he expects. It replaces the `likes` text question (same question count). Must stay quick: about a minute, all optional.

## Samples (made by the gallery designer)
`public/samples/<id>.webp` (full homepage, 1200 px wide, up to 2400 tall, <= 180 KB) and `public/samples/<id>-t.webp` (thumb, 600x750 top crop, <= 45 KB), listed in `config/samples.json`: [{id, name, style:"plain words, <= 8", tags:["shop"|"service"|"any"], w, h}]. 16 original designs, invented brands.

## Field
type "gallery", id `styles`, label "Which of these feel right?", help "Tap any you like. Tap the corner to see it bigger.", maxPicks 6, maxLinks 5.
Value: {picks:[sampleId], links:[{url,note}], why:["Colours","Layout","Photos","Fonts","Overall feel"]}. Validation: known ids for that client (retired ids already picked stay valid and visible), unique; url http/https only, <= 500 chars, "example.co.za" without a scheme gets https:// added; note <= 200; why from the list. The server NEVER fetches the links (no outside calls). An empty value counts as unanswered; any pick or link counts as answered.
Snapshots store the field, not the sample list. Form response adds `samples` for that client: matching tags first (shop clients: shop then any; others: service then any), then the rest.

## Staff
- Client page shows picks as thumbnails with names, plus links (as text with a safe external link: rel="noopener noreferrer", target _blank) and "why". Exports list names, ids and links.
- "Style gallery" page in the header menu: all samples, show or hide each, and upload our own: image (png/jpg/webp, magic-byte checked, <= 10 MB, max 4000 px a side), name, style words, tag. Stored in DATA_DIR/samples and the registry db, in backups. Uploaded images are served only to logged-in users, with the same preview rules as today. Hiding never breaks a client who already picked it. No thumbnails are generated server-side (no dependencies): the browser makes the 600x750 webp thumb with canvas and uploads both.
- API: GET /api/samples/:id (?thumb=1) for uploaded ones; GET/POST /api/admin/samples; PATCH /api/admin/samples/:id {hidden,name,style,tag}; DELETE only when nobody picked it.

## Interface
Grid of 2 columns on phones, 3 to 4 on desktop, 4:5 thumbs, radius 12, name and style words under each. The whole card is a real checkbox label: selected = lime outline plus a lime tick badge. A separate 44 px "bigger" button opens a full-height viewer (scrollable image, Like button, next and previous, Esc, focus trap, returns focus). First 8 shown, then "Show more". Lazy loading with fixed aspect ratio (no layout jump); on slow signal names stay readable. Counter "3 of 6 picked". Below it: "Seen a site you love?" with one link box, "Add another", an optional "What do you like about it?", and the hint "Any website or template link works." After the first pick or link, quiet chips "What do you like about them?". Follow FIXES.md rules: autosave, two-person merges (picks and links merge as sets; never redraw while he is in it), drafts, offline.
Vape Oasis: update config/clients/vape-oasis.json too (nothing is live yet).
