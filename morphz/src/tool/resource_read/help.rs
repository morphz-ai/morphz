use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HelpRequest {
    help: bool,
}

/// Only the standalone flag is an inline operation. Do not strip a target
/// or any other arguments before deciding to bypass physical dispatch.
pub(crate) fn is_request(arguments: &str) -> bool {
    arguments.len() <= super::MAX_ARGUMENT_BYTES
        && serde_json::from_str::<HelpRequest>(arguments).is_ok_and(|request| request.help)
}

pub(in crate::tool) const USAGE: &str = r#"read --help (native call: {"help":true}, alone)

Read one authorized resource. Supply exactly one:
- path: file or directory on the active execution node; also accepts a morphz://attachment/... URI from this Session.
- url (alias uri): public HTTP(S) URL or morphz://attachment/... URI; no cookies or login. HTML returns extracted text, not raw HTML.
- ref: {"source":"…","id":"…","revision":"…"}; reuse an observed revision unchanged. Sources: file, workspace:<node-id>, attachment, url, or a registered host:* namespace. An ID is not a grant.

Choose view and select for the resource:
- Directory: read {"path":".","view":"entries","select":{"recursive":true,"glob":"**/*.rs","limit":500}}. Match relative paths. Recursive queries omit hidden entries and directories unless include_hidden or include_directories is true. Follow next for remaining results.
- Text/code: text or auto; legacy path reads support query and start_line/end_line. JSON: json with pointer.
- Web: text with an optional exact heading. PDF: text or image with page.
- Image: image with crop [x,y,width,height] or original:true (inspect text in images directly with image/crop). OCR: optional view only where listed in metadata available_views. DOCX: text by paragraph; PPTX: text with page.
- CSV/TSV/XLSX: rows with limit and optional columns [first,last]; XLSX also accepts sheet.
- Registered tables: rows with optional select.query and select.sort {column_id,descending}. Books: entries for a contents page, text with select.entry for an exact section or select.page for its 1-based number.
- Directory or archive: entries. ZIP/TAR: select.entry for an exact member. Use bytes for a small byte window, where supported.
- Audio/video: auto gives metadata; frames uses at_ms or start_ms+end_ms (up to 6 frames); clip requires start_ms+end_ms (at most 10 seconds); transcript reads existing timed subtitles.
  For sound only, select an audio track index from metadata with select.track. If the route omits the media, do not infer its contents or retry the same clip.

Pages and columns start at 1; offsets and milliseconds start at 0. Time intervals exclude their end. If more is needed, pass next unchanged; legacy file text uses next_offset. complete applies to the requested view. Support depends on the source and execution node; metadata may list available_views.

Examples:
{"path":"paper.pdf","view":"text","select":{"page":2}}
{"path":"demo.mp4","view":"frames","select":{"at_ms":12000}}
{"path":"demo.mp4","view":"clip","select":{"start_ms":12000,"end_ms":15000}}
{"url":"https://example.com/"}"#;
