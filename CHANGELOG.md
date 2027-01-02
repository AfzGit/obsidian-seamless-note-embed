# Changelog

## 1.2.6

### Fixed
- Embedded headings are now corrected before the next paint, removing the brief flash of unshifted headings and duplicate provisional filename headings in Live Preview.
- Print processing remains synchronous so PDF bookmarks stay correct.

### Changed
- Live Preview now processes only the affected embed and its descendants when content changes, reusing the parent heading and source position index while the file and document are unchanged. It still falls back to a full pass when positions are unavailable or the document changes.

### Credits
- Thanks to [@Zoomer153](https://github.com/Zoomer153) for the heading flicker fix and Live Preview performance work in [#1](https://github.com/AfzGit/obsidian-seamless-note-embed/pull/1).

## 1.2.5 and earlier

See the [GitHub releases](https://github.com/AfzGit/obsidian-seamless-note-embed/releases) for earlier changes.
