# Changelog

Notable changes to EtymEx, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The site's changelog dialog is built from this file, so each entry must be a single-line,
plain-text bullet under a `###` group. `Unreleased` appears only in beta builds.

## [Unreleased]

## [0.2.9] - 2026-12-12

### Added

- Add language hub pages under /words for each supported language, a Methodology page, a readable lineage summary and traced date on word pages, reverse-lineage links to words that trace back to a form, and sibling-language summaries on multilingual entries.
- Add structured data for word pages, language hubs, and the homepage, with verified transliterations in non-Latin word titles and grounded source citations.

### Changed

- Serve featured traced words immediately on the homepage with direct word links and a browse link to the word index, while keeping discovery pages strictly cache-only.
- Align word page canonicals, sitemaps, and internal links across primary and secondary languages, mark untraced link targets as nofollow, and enable evidence-backed links on non-English entries.
- Keep saved word entries durable without a one-year expiry and index published words at write time instead of capping corpus discovery to a 1,000-word scan.

### Fixed

- Avoid marking known word pages as noindex during transient cache read errors, and keep beta builds noindex while preserving production canonicals.

## [0.2.8] - 2026-12-10

### Fixed

- Fix capitalized-only English headwords such as Christmas failing in English by aligning attested dictionary headword casing, unwrapping inline American Heritage diacritic tags, resolving capitalized compound components, allowing historical compound merges alongside synchronic surface analyses, and checking capitalized titles during auto lookup.
- Stop Wikipedia topic redirects from spawning unrelated lexical lookups, bind researched base-word origins into derived words' lineage chains, and surface everyday contemporary senses alongside specialist or older senses in word summaries and examples for words such as performative.

## [0.2.7] - 2026-12-07

### Added

- Add a GitHub Star button with a live star count to the site header.

### Changed

- Rename the Source link in the site footer to Source Code.

### Fixed

- Fix Japanese, Hindi, Urdu, Sanskrit, and accented word pages failing with a server error when setting CDN cache tags.

## [0.2.6] - 2026-12-03

### Changed

- Lower the daily cap on lookups that miss the cache from 200 to 30 per visitor, to keep server CPU within Vercel's free allowance; cached words are not counted.
- Disallow known AI training crawlers by name in robots.txt, including the Google-Extended and Applebot-Extended tokens; search engines and AI answer tools are still allowed.
- Cache word pages on Vercel's CDN for a day so repeat visits skip the server render; tracing a word clears its cached page, so the result still shows on the next load.

## [0.2.5] - 2026-12-01

### Changed

- Skip the root-finding model call for words whose sources show a single morpheme, and stop fetching Wikipedia and Incels Wiki articles for related terms, so English lookups make fewer paid and external calls.

### Fixed

- Stop lookups of inflected words such as plummeted from failing when the model labels a word's form differently from its sources; the sources' labels now win.
- Trace inflected words such as dwindled through their base word: they are labeled from Wiktionary's form-of markup and now show the base word's sourced origin, instead of being treated as words with no recorded origin.
- Stop inflected words in other languages, such as Portuguese cantaram, from showing an empty extra entry before their real one.
- Pre-warm pronunciation audio only for the language a page opens on, once per lookup, and for Japanese use the kana reading the Play button speaks, so pre-warmed clips are the ones that get played.
- Count every model call against the monthly budget, including timed-out calls and responses that arrive without usage figures, and skip a synthesis retry once the budget is reached.

## [0.2.4] - 2026-11-30

### Changed

- Allow model-suggested lookups for Japanese, Hindi, Urdu, and Sanskrit in production when enabled, not only in beta.

### Fixed

- Stop English root extraction from running out of output tokens before it returns any roots. Root extraction, synthesis and the lookup fallback each now cap output at 10k tokens, and root extraction and the lookup fallback get 30 seconds instead of 15.
- Back off from Wiktionary, Wikipedia, and Wikidata for their requested Retry-After window after a rate limit, and identify the app to them with a contact URL.

## [0.2.3] - 2026-11-29

### Added

- Consult Merriam-Webster's Collegiate Dictionary for English word origins, first-known-use dates, and independent corroboration, with attribution on word pages and the FAQ page.
- Add a Sources and attributions section to the FAQ page and a Source repository link in the site footer.

### Changed

- Promote etymology-bearing dictionaries ahead of definitions-only Wiktionary stubs and corroborate unambiguous single-history ancestry stages across independent publishers.
- Pre-warm the primary pronunciation audio in parallel during live synthesis so first playback responds immediately from cache.
- Expand FreeDictionaryAPI senses-only fallback to Hindi, Urdu, Sanskrit, and Japanese with visible attribution.
- Update the homepage headline to Where words come from.
- Fill the search field when clicking an autocomplete suggestion without submitting until you press Enter or click Look up.

### Fixed

- Pair each pronunciation audio button directly beside its matching IPA reading instead of grouping all buttons at the end.

## [0.2.2] - 2026-11-28

### Changed

- Rotate the homepage 3D die so 3 faces forward at rest and hovering reveals 1 on top, 3 in front, and 5 on the right.

## [0.2.1] - 2026-11-28

### Changed

- Show all meaning tabs immediately without a Change meaning toggle and open the first matching meaning by default instead of asking you to pick one.
- Tell clearer, forward-flowing etymology stories with a one-line summary that includes the word's meaning and doubles as the homepage Recently explored byline.
- Display each ancestry stage's meaning directly inside its lineage block by default, keeping source quotes and links one click away.
- Show quiet shimmers while the homepage recent list and word pages load instead of flashing fallback states.
- Smooth out lineage tree dragging, chart scrubbing, live trace updates, autocomplete, and page navigation with lower Redis and client-bundle overhead.

### Fixed

- Correct the homepage 3D dice face layout to a standard Western six-sided die with opposite faces summing to seven and 1 on top, 2 in front, and 3 on the right.

## [0.2.0] - 2026-11-25

### Added

- Explore Hindi, Urdu, and Sanskrit words in their native scripts, with source-backed transliterations, right-to-left Urdu text, and fonts for Devanagari and Urdu.
- Explore Japanese words with source-backed histories, word-origin labels, Japanese typography, and credited JMdict, NINJAL, and Old Japanese sources.
- Search Japanese in kana, kanji, or rōmaji, with verified romanizations, spelling variants, and grammatical forms opening their dictionary entries.
- Search in Auto to find every supported language for a spelling, or pick one from the search language menu.
- Choose between distinct histories of one spelling, including capitalized names and lowercase words such as the Spanish name Macarena and its adjective.
- Follow attested lineage forms, spelling counterparts, and romanization links across supported languages.
- Read an origin summary for the selected meaning below the headword, with source links for that history and its forms.
- Search prefixes and suffixes such as pan- and -ness, and find Wiktionary headwords in autocomplete.
- Watch dictionary and Exa retrieval activity as research expands to components, variants, and ancestors.
- Hear Hindi and Urdu pronunciations and a labelled Hindi reading of Sanskrit.
- Preview upcoming changes at beta.etymex.com, with unreleased entries in its changelog.

### Changed

- Read Italian, Spanish, French, and Portuguese entries in English, with usage examples in the word's own language and English translations; these languages are no longer in beta.
- Switch languages and meanings with the same tabs on saved and live entries, keeping your selection when sharing, reloading, or going Back and Forward.
- Keep tracing related meanings while switching tabs, with each matching history opening as it becomes ready.
- Retry a failed language on its own while other languages stay available, and see why when no lineage is available.
- See saved entries refresh in the background when you search for them, or retrace older research on demand.
- Hear the selected language and reading, with female default voices chosen by language.
- Keep your search language and typed search when navigating or changing language.
- See the full EtymEx logo highlight on hover or keyboard focus, with a matching wordmark favicon.

## [0.1.0] - 2026-11-07

### First release, with all features consolidated

- Trace the origin of any English word or phrase back through the languages it passed through.
- Follow each word's lineage in an interactive tree.
- See a confidence rating and sources for every stage of a lineage, grounded in dictionary evidence.
- Explore root morphemes and the words that share them.
- Read a short story of each word's history, with two contrasting usage examples.
- Follow words with independent histories through separate stories and lineages.
- Look up words in Italian, Spanish, French, and Portuguese (beta), with paired local and English text.
- Draw on general and specialist dictionaries, including historical ones for Old English, Latin, and Ancient Greek.
- Watch new traces arrive live, section by section.
- Check parts of speech, hear pronunciations, and see usage over time.
- Find synonyms, antonyms, homophones, easily confused words, and see-also links.
- Get autocomplete and typo suggestions while searching.
- Open a random word or revisit recent searches.
- Share a page for every traced word, and browse them all in the index.
- Switch between light and dark themes.
- See the current version and changelog from the site header.
