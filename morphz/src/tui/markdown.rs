use super::{display_width, pad_line_to_width, truncate_display_width, Theme};
use pulldown_cmark::{
    Alignment, BlockQuoteKind, CodeBlockKind, Event, HeadingLevel, LinkType, Options, Parser, Tag,
    TagEnd,
};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};

pub(super) fn render(markdown: &str, theme: Theme, width: u16) -> Vec<Line<'static>> {
    let mut options = Options::empty();
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TASKLISTS);
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_SMART_PUNCTUATION);
    options.insert(Options::ENABLE_GFM);

    let mut renderer = Renderer::new(theme, width);
    for event in Parser::new_ext(markdown, options) {
        renderer.event(event);
    }
    renderer.finish()
}

#[derive(Debug)]
enum BlockContainer {
    Quote,
    List {
        next: Option<u64>,
        indent_cols: usize,
        pending_marker: Option<String>,
    },
}

#[derive(Debug)]
struct TableState {
    alignments: Vec<Alignment>,
    header: Vec<String>,
    rows: Vec<Vec<String>>,
    current_row: Vec<String>,
    current_cell: String,
    link_stack: Vec<(String, String)>,
    image_stack: Vec<String>,
    in_head: bool,
    in_cell: bool,
}

impl TableState {
    fn new(alignments: Vec<Alignment>) -> Self {
        Self {
            alignments,
            header: Vec::new(),
            rows: Vec::new(),
            current_row: Vec::new(),
            current_cell: String::new(),
            link_stack: Vec::new(),
            image_stack: Vec::new(),
            in_head: false,
            in_cell: false,
        }
    }

    fn push_cell_fragment(&mut self, fragment: &str) {
        self.current_cell.push_str(fragment);
        if let Some((_, label)) = self.link_stack.last_mut() {
            label.push_str(fragment);
        }
    }
}

struct Renderer {
    theme: Theme,
    width: u16,
    lines: Vec<Line<'static>>,
    current: Vec<Span<'static>>,
    line_prefixed: bool,
    containers: Vec<BlockContainer>,
    heading_level: Option<HeadingLevel>,
    emphasis_depth: usize,
    strong_depth: usize,
    strike_depth: usize,
    in_code_block: bool,
    code_block_lang: Option<String>,
    code_block_buf: String,
    table: Option<TableState>,
    link_destinations: Vec<(String, String)>,
    image_destinations: Vec<String>,
}

impl Renderer {
    fn new(theme: Theme, width: u16) -> Self {
        Self {
            theme,
            width,
            lines: Vec::new(),
            current: Vec::new(),
            line_prefixed: false,
            containers: Vec::new(),
            heading_level: None,
            emphasis_depth: 0,
            strong_depth: 0,
            strike_depth: 0,
            in_code_block: false,
            code_block_lang: None,
            code_block_buf: String::new(),
            table: None,
            link_destinations: Vec::new(),
            image_destinations: Vec::new(),
        }
    }

    fn quote_depth(&self) -> usize {
        self.containers
            .iter()
            .filter(|container| matches!(container, BlockContainer::Quote))
            .count()
    }

    fn has_list_container(&self) -> bool {
        self.containers
            .iter()
            .any(|container| matches!(container, BlockContainer::List { .. }))
    }

    fn prefix_cols(&self) -> usize {
        self.containers
            .iter()
            .map(|container| match container {
                BlockContainer::Quote => 2,
                BlockContainer::List { indent_cols, .. } => *indent_cols,
            })
            .sum()
    }

    fn event(&mut self, event: Event<'_>) {
        if self.in_code_block {
            match event {
                Event::End(TagEnd::CodeBlock) => self.end_code_block(),
                Event::Text(text) | Event::Code(text) => self.code_block_buf.push_str(&text),
                Event::SoftBreak | Event::HardBreak => self.code_block_buf.push('\n'),
                _ => {}
            }
            return;
        }
        if let Some(table) = self.table.as_mut() {
            match event {
                Event::Start(tag) => match tag {
                    Tag::TableHead => {
                        table.in_head = true;
                        table.current_row.clear();
                    }
                    Tag::TableRow => table.current_row.clear(),
                    Tag::TableCell => {
                        table.in_cell = true;
                        table.current_cell.clear();
                        table.link_stack.clear();
                        table.image_stack.clear();
                    }
                    Tag::Link {
                        link_type,
                        dest_url,
                        ..
                    } if table.in_cell => {
                        let shown = if matches!(link_type, LinkType::Autolink | LinkType::Email) {
                            String::new()
                        } else {
                            dest_url.into_string()
                        };
                        table.link_stack.push((shown, String::new()));
                    }
                    Tag::Image { dest_url, .. } if table.in_cell => {
                        table.image_stack.push(dest_url.into_string());
                        table.push_cell_fragment("image: ");
                    }
                    _ => {}
                },
                Event::End(tag) => match tag {
                    TagEnd::TableHead => {
                        if !table.current_row.is_empty() {
                            table.header = std::mem::take(&mut table.current_row);
                        }
                        table.in_head = false;
                    }
                    TagEnd::TableRow => {
                        let row = std::mem::take(&mut table.current_row);
                        if table.in_head && table.header.is_empty() {
                            table.header = row;
                        } else {
                            table.rows.push(row);
                        }
                    }
                    TagEnd::TableCell => {
                        table.in_cell = false;
                        table.link_stack.clear();
                        table.image_stack.clear();
                        table
                            .current_row
                            .push(std::mem::take(&mut table.current_cell).trim().to_string());
                    }
                    TagEnd::Table => {
                        if let Some(finished) = self.table.take() {
                            self.render_table(finished);
                        }
                    }
                    TagEnd::Link if table.in_cell => {
                        if let Some((destination, label)) = table.link_stack.pop() {
                            if !destination.is_empty() && label.trim() != destination.trim() {
                                if label.trim().is_empty() {
                                    table.push_cell_fragment(&destination);
                                } else {
                                    table.push_cell_fragment(&format!(" ({destination})"));
                                }
                            }
                        }
                    }
                    TagEnd::Image if table.in_cell => {
                        if let Some(destination) = table.image_stack.pop() {
                            if !destination.is_empty() {
                                table.push_cell_fragment(&format!(" ({destination})"));
                            }
                        }
                    }
                    _ => {}
                },
                Event::Text(text) | Event::Code(text) if table.in_cell => {
                    table.push_cell_fragment(&text.replace(['\r', '\n', '\t'], " "));
                }
                Event::InlineMath(math) if table.in_cell => {
                    table.push_cell_fragment(&format!(
                        "${}$",
                        math.replace(['\r', '\n', '\t'], " ")
                    ));
                }
                Event::Html(html) | Event::InlineHtml(html) if table.in_cell => {
                    table.push_cell_fragment(&html.replace(['\r', '\n', '\t'], " "));
                }
                Event::FootnoteReference(label) if table.in_cell => {
                    table.push_cell_fragment(&format!("[^{label}]"));
                }
                Event::TaskListMarker(checked) if table.in_cell => {
                    table.push_cell_fragment(if checked { "[✓] " } else { "[ ] " });
                }
                Event::SoftBreak | Event::HardBreak if table.in_cell => {
                    table.push_cell_fragment(" ");
                }
                _ => {}
            }
            return;
        }
        match event {
            Event::Start(tag) => self.start(tag),
            Event::End(tag) => self.end(tag),
            Event::Text(text) => self.push_text(&text, self.text_style()),
            Event::Code(code) => self.push_text(
                &code,
                Style::default()
                    .fg(self.theme.tool)
                    .bg(self.theme.surface_code),
            ),
            Event::InlineMath(math) => self.push_text(
                &format!("${math}$"),
                Style::default().fg(self.theme.brand_soft),
            ),
            Event::DisplayMath(math) => {
                self.finish_line(false);
                self.push_text(
                    &format!("$${math}$$"),
                    Style::default().fg(self.theme.brand_soft),
                );
                self.finish_line(false);
                self.blank_line();
            }
            Event::Html(html) | Event::InlineHtml(html) => {
                self.push_text(&html, Style::default().fg(self.theme.text_muted));
            }
            Event::FootnoteReference(label) => self.push_text(
                &format!("[^{label}]"),
                Style::default()
                    .fg(self.theme.brand_soft)
                    .add_modifier(Modifier::UNDERLINED),
            ),
            // In a chat transcript, the model's line breaks carry presentation
            // intent (poetry is the most obvious example). CommonMark treats a
            // single newline as a soft break and normally folds it into a space,
            // but doing that here destroys the original response layout.
            Event::SoftBreak | Event::HardBreak => {
                if let Some((_, label)) = self.link_destinations.last_mut() {
                    label.push('\n');
                }
                self.finish_line(true);
            }
            Event::Rule => {
                self.finish_line(false);
                let avail = usize::from(self.width)
                    .saturating_sub(self.prefix_cols())
                    .clamp(1, 64);
                self.push_text(
                    &"─".repeat(avail),
                    Style::default().fg(self.theme.border_subtle),
                );
                self.finish_line(false);
                self.blank_line();
            }
            Event::TaskListMarker(checked) => self.push_text(
                if checked { "[✓] " } else { "[ ] " },
                Style::default().fg(if checked {
                    self.theme.success
                } else {
                    self.theme.text_muted
                }),
            ),
        }
    }

    fn start(&mut self, tag: Tag<'_>) {
        match tag {
            Tag::Paragraph => {
                if !self.current.is_empty() {
                    self.finish_line(false);
                }
            }
            Tag::Heading { level, .. } => {
                self.finish_line(false);
                self.heading_level = Some(level);
            }
            Tag::BlockQuote(kind) => {
                self.finish_line(false);
                self.containers.push(BlockContainer::Quote);
                if let Some(alert) = kind {
                    let (label, color) = match alert {
                        BlockQuoteKind::Note => ("NOTE", self.theme.brand),
                        BlockQuoteKind::Tip => ("TIP", self.theme.success),
                        BlockQuoteKind::Important => ("IMPORTANT", self.theme.focus),
                        BlockQuoteKind::Warning => ("WARNING", self.theme.warning),
                        BlockQuoteKind::Caution => ("CAUTION", self.theme.error),
                    };
                    self.push_text(
                        label,
                        Style::default().fg(color).add_modifier(Modifier::BOLD),
                    );
                    self.finish_line(true);
                }
            }
            Tag::CodeBlock(kind) => {
                self.finish_line(false);
                self.in_code_block = true;
                self.code_block_buf.clear();
                self.code_block_lang = match kind {
                    CodeBlockKind::Fenced(language) => {
                        let trimmed = language.split_whitespace().next().unwrap_or("").trim();
                        (!trimmed.is_empty()).then(|| trimmed.to_string())
                    }
                    CodeBlockKind::Indented => None,
                };
            }
            Tag::Table(alignments) => {
                self.finish_line(false);
                self.table = Some(TableState::new(alignments));
            }
            Tag::List(first) => {
                self.finish_line(false);
                self.containers.push(BlockContainer::List {
                    next: first,
                    indent_cols: 2,
                    pending_marker: None,
                });
            }
            Tag::Item => self.start_item(),
            Tag::Emphasis => self.emphasis_depth += 1,
            Tag::Strong => self.strong_depth += 1,
            Tag::Strikethrough => self.strike_depth += 1,
            Tag::Link {
                link_type,
                dest_url,
                ..
            } => {
                let shown = if matches!(link_type, LinkType::Autolink | LinkType::Email) {
                    String::new()
                } else {
                    dest_url.into_string()
                };
                self.link_destinations.push((shown, String::new()));
            }
            Tag::Image { dest_url, .. } => {
                self.image_destinations.push(dest_url.into_string());
                self.push_text("image: ", Style::default().fg(self.theme.text_muted));
            }
            Tag::HtmlBlock => {
                self.finish_line(false);
            }
            Tag::FootnoteDefinition(_)
            | Tag::DefinitionList
            | Tag::DefinitionListTitle
            | Tag::DefinitionListDefinition
            | Tag::TableHead
            | Tag::TableRow
            | Tag::TableCell
            | Tag::Superscript
            | Tag::Subscript
            | Tag::MetadataBlock(_) => {}
        }
    }

    fn end(&mut self, tag: TagEnd) {
        match tag {
            TagEnd::Paragraph => {
                self.finish_line(false);
                self.blank_line();
            }
            TagEnd::Heading(level) => {
                let prefix_cols = self.prefix_cols();
                let heading_w: usize = self
                    .current
                    .iter()
                    .map(|span| display_width(span.content.as_ref()))
                    .sum::<usize>()
                    .saturating_sub(prefix_cols);
                self.heading_level = None;
                self.finish_line(false);
                if level == HeadingLevel::H1 {
                    let max_rule = usize::from(self.width).saturating_sub(prefix_cols).max(1);
                    let rule_len = heading_w.clamp(3.min(max_rule), max_rule);
                    self.push_text(
                        &"─".repeat(rule_len),
                        Style::default().fg(self.theme.border_strong),
                    );
                    self.finish_line(false);
                }
                self.blank_line();
            }
            TagEnd::BlockQuote(_) => {
                self.finish_line(false);
                if let Some(pos) = self
                    .containers
                    .iter()
                    .rposition(|container| matches!(container, BlockContainer::Quote))
                {
                    self.containers.remove(pos);
                }
                self.blank_line();
            }
            TagEnd::CodeBlock => self.end_code_block(),
            TagEnd::List(_) => {
                self.finish_line(false);
                if let Some(pos) = self
                    .containers
                    .iter()
                    .rposition(|container| matches!(container, BlockContainer::List { .. }))
                {
                    self.containers.remove(pos);
                }
                if !self.has_list_container() {
                    self.blank_line();
                }
            }
            TagEnd::Item => {
                let has_pending = self
                    .containers
                    .iter()
                    .rev()
                    .find_map(|container| match container {
                        BlockContainer::List { pending_marker, .. } => {
                            Some(pending_marker.is_some())
                        }
                        BlockContainer::Quote => None,
                    })
                    .unwrap_or(false);
                if has_pending {
                    self.ensure_line_prefix();
                }
                self.finish_line(false);
            }
            TagEnd::Emphasis => self.emphasis_depth = self.emphasis_depth.saturating_sub(1),
            TagEnd::Strong => self.strong_depth = self.strong_depth.saturating_sub(1),
            TagEnd::Strikethrough => self.strike_depth = self.strike_depth.saturating_sub(1),
            TagEnd::Link => {
                if let Some((destination, label)) = self.link_destinations.pop() {
                    if !destination.is_empty() && label.trim() != destination.trim() {
                        self.push_text(
                            &format!(" ({destination})"),
                            Style::default().fg(self.theme.text_muted),
                        );
                    }
                }
            }
            TagEnd::Image => {
                if let Some(destination) = self.image_destinations.pop() {
                    if !destination.is_empty() {
                        self.push_text(
                            &format!(" ({destination})"),
                            Style::default().fg(self.theme.text_muted),
                        );
                    }
                }
            }
            TagEnd::HtmlBlock => {
                self.finish_line(false);
                self.blank_line();
            }
            TagEnd::FootnoteDefinition
            | TagEnd::DefinitionList
            | TagEnd::DefinitionListTitle
            | TagEnd::DefinitionListDefinition
            | TagEnd::Table
            | TagEnd::TableHead
            | TagEnd::TableRow
            | TagEnd::TableCell
            | TagEnd::Superscript
            | TagEnd::Subscript
            | TagEnd::MetadataBlock(_) => {}
        }
    }

    fn end_code_block(&mut self) {
        self.in_code_block = false;
        let lang = self.code_block_lang.take();
        let raw = std::mem::take(&mut self.code_block_buf)
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .replace('\t', "    ");
        let raw = raw.strip_suffix('\n').unwrap_or(&raw);
        let prefix_cols = self.prefix_cols();
        let avail = usize::from(self.width).saturating_sub(prefix_cols).max(1);
        let block_width = avail.min(96);

        let mut header_spans = self.block_prefix_spans(true);
        let max_lang_w = block_width.saturating_sub(4);
        if let Some(language) = lang.as_deref().filter(|_| max_lang_w > 0) {
            let shown_lang = truncate_display_width(language, max_lang_w);
            let label_w = 3 + display_width(&shown_lang) + 1;
            let fill = block_width.saturating_sub(label_w);
            header_spans.push(Span::styled(
                "╭─ ",
                Style::default().fg(self.theme.border_subtle),
            ));
            header_spans.push(Span::styled(
                shown_lang,
                Style::default()
                    .fg(self.theme.brand_soft)
                    .add_modifier(Modifier::BOLD),
            ));
            header_spans.push(Span::styled(
                format!(" {}", "─".repeat(fill)),
                Style::default().fg(self.theme.border_subtle),
            ));
        } else {
            header_spans.push(Span::styled(
                format!("╭{}", "─".repeat(block_width.saturating_sub(1))),
                Style::default().fg(self.theme.border_subtle),
            ));
        }
        self.lines.push(Line::from(header_spans));

        let code_lines: Vec<&str> = if raw.is_empty() {
            vec![""]
        } else {
            raw.split('\n').collect()
        };
        for line in code_lines {
            let (code_spans, row_bg) = highlight_code_line(line, lang.as_deref(), self.theme);
            let mut row_spans = self.block_prefix_spans(false);
            row_spans.push(Span::styled(
                "│ ",
                Style::default()
                    .fg(self.theme.border_subtle)
                    .bg(Color::Reset),
            ));
            for mut span in code_spans {
                if row_bg != Color::Reset && span.style.bg.is_none() {
                    span.style = span.style.bg(row_bg);
                }
                row_spans.push(span);
            }
            self.lines.push(pad_line_to_width(
                row_spans,
                prefix_cols + block_width,
                row_bg,
            ));
        }

        let mut footer_spans = self.block_prefix_spans(false);
        footer_spans.push(Span::styled(
            format!("╰{}", "─".repeat(block_width.saturating_sub(1))),
            Style::default().fg(self.theme.border_subtle),
        ));
        self.lines.push(Line::from(footer_spans));
        self.blank_line();
    }

    fn render_table(&mut self, table: TableState) {
        let col_count = table
            .header
            .len()
            .max(table.rows.iter().map(Vec::len).max().unwrap_or(0))
            .max(table.alignments.len());
        if col_count == 0 {
            return;
        }
        let prefix_cols = self.prefix_cols();
        let max_table_w = usize::from(self.width).saturating_sub(prefix_cols).max(1);
        let chrome_w = col_count * 3 + 1;
        if max_table_w < chrome_w + col_count {
            if !table.header.is_empty() {
                let mut header_spans = self.block_prefix_spans(true);
                header_spans.push(Span::styled(
                    truncate_display_width(&table.header.join(" | "), max_table_w),
                    Style::default()
                        .fg(self.theme.text_primary)
                        .add_modifier(Modifier::BOLD),
                ));
                self.lines.push(Line::from(header_spans));
            }
            for row in &table.rows {
                let summary = if table.header.is_empty() {
                    row.join(" | ")
                } else {
                    row.iter()
                        .enumerate()
                        .map(|(idx, cell)| {
                            let key = table.header.get(idx).map(String::as_str).unwrap_or("col");
                            format!("{key}: {cell}")
                        })
                        .collect::<Vec<_>>()
                        .join(" · ")
                };
                let mut row_spans = self.block_prefix_spans(table.header.is_empty());
                row_spans.push(Span::styled(
                    truncate_display_width(&format!("• {summary}"), max_table_w),
                    Style::default().fg(self.theme.text_primary),
                ));
                self.lines.push(Line::from(row_spans));
            }
            self.blank_line();
            return;
        }

        let avail_cell_w = max_table_w - chrome_w;
        let min_col_w = 4.min((avail_cell_w / col_count).max(1));
        let mut widths = vec![min_col_w; col_count];
        for (idx, cell) in table.header.iter().enumerate() {
            widths[idx] = widths[idx].max(display_width(cell.as_str()));
        }
        for row in &table.rows {
            for (idx, cell) in row.iter().enumerate() {
                widths[idx] = widths[idx].max(display_width(cell.as_str()));
            }
        }
        let total_w: usize = widths.iter().sum();
        if total_w > avail_cell_w {
            let mut excess = total_w - avail_cell_w;
            let mut adjustable: Vec<usize> = (0..col_count).collect();
            adjustable.sort_by(|a, b| widths[*b].cmp(&widths[*a]));
            for step in 0..col_count {
                if excess == 0 {
                    break;
                }
                let idx = adjustable[step];
                let reducible = widths[idx].saturating_sub(min_col_w);
                if reducible == 0 {
                    continue;
                }
                let next_floor = adjustable
                    .get(step + 1)
                    .map(|next| widths[*next].max(min_col_w))
                    .unwrap_or(min_col_w);
                let per_col_gap = widths[idx].saturating_sub(next_floor);
                let group_len = step + 1;
                let max_group_cut = per_col_gap.saturating_mul(group_len);
                if excess >= max_group_cut {
                    for &member in &adjustable[..=step] {
                        widths[member] -= per_col_gap;
                    }
                    excess -= max_group_cut;
                } else {
                    let base = excess / group_len;
                    let rem = excess % group_len;
                    for (pos, &member) in adjustable[..=step].iter().enumerate() {
                        let cut = base + usize::from(pos < rem);
                        widths[member] = widths[member].saturating_sub(cut).max(min_col_w);
                    }
                    excess = 0;
                }
            }
        }

        let border_line = |left: &str, mid: &str, right: &str| -> String {
            let segments: Vec<String> = widths.iter().map(|w| "─".repeat(*w + 2)).collect();
            format!("{left}{}{right}", segments.join(mid))
        };

        let mut top = self.block_prefix_spans(true);
        top.push(Span::styled(
            border_line("┌", "┬", "┐"),
            Style::default().fg(self.theme.border_subtle),
        ));
        self.lines.push(Line::from(top));

        if !table.header.is_empty() {
            let line = self.format_table_row(&table.header, &widths, &table.alignments, true);
            self.lines.push(line);
            if !table.rows.is_empty() {
                let mut mid = self.block_prefix_spans(false);
                mid.push(Span::styled(
                    border_line("├", "┼", "┤"),
                    Style::default().fg(self.theme.border_strong),
                ));
                self.lines.push(Line::from(mid));
            }
        }

        for row in &table.rows {
            let line = self.format_table_row(row, &widths, &table.alignments, false);
            self.lines.push(line);
        }

        let mut bottom = self.block_prefix_spans(false);
        bottom.push(Span::styled(
            border_line("└", "┴", "┘"),
            Style::default().fg(self.theme.border_subtle),
        ));
        self.lines.push(Line::from(bottom));
        self.blank_line();
    }

    fn format_table_row(
        &mut self,
        cells: &[String],
        widths: &[usize],
        alignments: &[Alignment],
        is_header: bool,
    ) -> Line<'static> {
        let mut spans = self.block_prefix_spans(false);
        let border_color = if is_header {
            self.theme.border_strong
        } else {
            self.theme.border_subtle
        };
        let cell_bg = if is_header {
            self.theme.surface_elevated
        } else {
            Color::Reset
        };
        let cell_style = if is_header {
            Style::default()
                .fg(self.theme.text_primary)
                .bg(cell_bg)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(self.theme.text_primary)
        };
        spans.push(Span::styled("│", Style::default().fg(border_color)));
        for (idx, width) in widths.iter().enumerate() {
            let raw = cells.get(idx).map(String::as_str).unwrap_or("");
            let alignment = alignments.get(idx).copied().unwrap_or(Alignment::None);
            let padded = align_table_cell(raw, *width, alignment);
            spans.push(Span::styled(format!(" {padded} "), cell_style));
            spans.push(Span::styled("│", Style::default().fg(border_color)));
        }
        Line::from(spans)
    }

    fn block_prefix_spans(&mut self, consume_item_marker: bool) -> Vec<Span<'static>> {
        let mut spans = Vec::new();
        for container in &mut self.containers {
            match container {
                BlockContainer::Quote => spans.push(Span::styled(
                    "│ ",
                    Style::default().fg(self.theme.brand_soft).bg(Color::Reset),
                )),
                BlockContainer::List {
                    indent_cols,
                    pending_marker,
                    ..
                } => {
                    if consume_item_marker {
                        if let Some(marker) = pending_marker.take() {
                            spans.push(Span::styled(
                                marker,
                                Style::default().fg(self.theme.brand_soft).bg(Color::Reset),
                            ));
                            continue;
                        }
                    }
                    spans.push(Span::styled(
                        " ".repeat(*indent_cols),
                        Style::default().bg(Color::Reset),
                    ));
                }
            }
        }
        spans
    }

    fn start_item(&mut self) {
        self.finish_line(false);
        if let Some(BlockContainer::List {
            next,
            indent_cols,
            pending_marker,
        }) = self
            .containers
            .iter_mut()
            .rev()
            .find(|container| matches!(container, BlockContainer::List { .. }))
        {
            let marker = match next {
                Some(number) => {
                    let text = format!("{number}. ");
                    *next = Some(number.saturating_add(1));
                    text
                }
                None => "• ".to_string(),
            };
            *indent_cols = display_width(&marker);
            *pending_marker = Some(marker);
        }
    }

    fn push_text(&mut self, text: &str, style: Style) {
        if let Some((_, label)) = self.link_destinations.last_mut() {
            label.push_str(text);
        }
        let normalized = if text.contains('\t') || text.contains('\r') {
            std::borrow::Cow::Owned(
                text.replace("\r\n", "\n")
                    .replace('\r', "\n")
                    .replace('\t', "    "),
            )
        } else {
            std::borrow::Cow::Borrowed(text)
        };
        let mut fragments = normalized.split('\n').peekable();
        while let Some(fragment) = fragments.next() {
            if !fragment.is_empty() {
                self.ensure_line_prefix();
                self.current.push(Span::styled(fragment.to_string(), style));
            }
            if fragments.peek().is_some() {
                self.finish_line(true);
            }
        }
    }

    fn ensure_line_prefix(&mut self) {
        if self.line_prefixed {
            return;
        }
        let prefix = self.block_prefix_spans(true);
        self.current.extend(prefix);
        self.line_prefixed = true;
    }

    fn text_style(&self) -> Style {
        let in_quote = self.quote_depth() > 0;
        let color = match self.heading_level {
            Some(HeadingLevel::H1) => self.theme.brand,
            Some(HeadingLevel::H2) => self.theme.text_primary,
            Some(HeadingLevel::H3) => self.theme.brand_soft,
            Some(_) => self.theme.text_secondary,
            None if !self.link_destinations.is_empty() => self.theme.brand,
            None if in_quote => self.theme.text_secondary,
            None => self.theme.text_primary,
        };
        let mut modifiers = Modifier::empty();
        if self.heading_level.is_some() || self.strong_depth > 0 {
            modifiers |= Modifier::BOLD;
        }
        if matches!(
            self.heading_level,
            Some(HeadingLevel::H4 | HeadingLevel::H5 | HeadingLevel::H6)
        ) || self.emphasis_depth > 0
            || in_quote
        {
            modifiers |= Modifier::ITALIC;
        }
        if self.strike_depth > 0 {
            modifiers |= Modifier::CROSSED_OUT;
        }
        if !self.link_destinations.is_empty() {
            modifiers |= Modifier::UNDERLINED;
        }
        Style::default().fg(color).add_modifier(modifiers)
    }

    fn finish_line(&mut self, force: bool) {
        if force || !self.current.is_empty() {
            self.lines
                .push(Line::from(std::mem::take(&mut self.current)));
        }
        self.line_prefixed = false;
    }

    fn blank_line(&mut self) {
        self.finish_line(false);
        let already_blank = self.lines.is_empty()
            || self
                .lines
                .last()
                .is_some_and(|line| line.spans.iter().all(|span| span.content.is_empty()));
        if !already_blank {
            self.lines.push(Line::from(""));
        }
    }

    fn finish(mut self) -> Vec<Line<'static>> {
        if let Some(table) = self.table.take() {
            self.render_table(table);
        }
        if self.in_code_block {
            self.end_code_block();
        }
        self.finish_line(false);
        while self
            .lines
            .last()
            .is_some_and(|line| line.spans.iter().all(|span| span.content.is_empty()))
        {
            self.lines.pop();
        }
        if self.lines.is_empty() {
            self.lines.push(Line::from(""));
        }
        self.lines
    }
}

fn align_table_cell(raw: &str, width: usize, alignment: Alignment) -> String {
    let text = truncate_display_width(raw, width);
    let text_w = display_width(text.as_str());
    let pad = width.saturating_sub(text_w);
    match alignment {
        Alignment::Right => format!("{}{}", " ".repeat(pad), text),
        Alignment::Center => {
            let left = pad / 2;
            let right = pad - left;
            format!("{}{}{}", " ".repeat(left), text, " ".repeat(right))
        }
        Alignment::Left | Alignment::None => format!("{}{}", text, " ".repeat(pad)),
    }
}

fn highlight_code_line(
    line: &str,
    lang: Option<&str>,
    theme: Theme,
) -> (Vec<Span<'static>>, Color) {
    let lang_lower = lang.map(|l| l.to_ascii_lowercase());
    if matches!(lang_lower.as_deref(), Some("diff" | "patch")) {
        if line.starts_with("+++")
            || line.starts_with("---")
            || line.starts_with("diff ")
            || line.starts_with("index ")
        {
            return (
                vec![Span::styled(
                    line.to_string(),
                    Style::default()
                        .fg(theme.text_muted)
                        .add_modifier(Modifier::BOLD),
                )],
                theme.surface_code,
            );
        }
        if line.starts_with("@@") {
            return (
                vec![Span::styled(
                    line.to_string(),
                    Style::default()
                        .fg(theme.brand_soft)
                        .add_modifier(Modifier::BOLD),
                )],
                theme.surface_elevated,
            );
        }
        if line.starts_with('+') {
            return (
                vec![Span::styled(
                    line.to_string(),
                    Style::default().fg(theme.success),
                )],
                theme.surface_diff_add,
            );
        }
        if line.starts_with('-') {
            return (
                vec![Span::styled(
                    line.to_string(),
                    Style::default().fg(theme.error),
                )],
                theme.surface_diff_del,
            );
        }
        return (
            vec![Span::styled(
                line.to_string(),
                Style::default().fg(theme.text_secondary),
            )],
            theme.surface_code,
        );
    }

    let is_config = matches!(
        lang_lower.as_deref(),
        Some("json" | "toml" | "yaml" | "yml" | "ini")
    );
    let is_hash_comment_lang = matches!(
        lang_lower.as_deref(),
        Some(
            "python"
                | "py"
                | "bash"
                | "sh"
                | "zsh"
                | "shell"
                | "yaml"
                | "yml"
                | "toml"
                | "ini"
                | "ruby"
                | "rb"
                | "perl"
                | "pl"
                | "r"
                | "makefile"
        )
    );
    let is_rust = matches!(lang_lower.as_deref(), Some("rust" | "rs"));
    let is_slash_comment_lang =
        !is_hash_comment_lang && !is_config && lang_lower.as_deref() != Some("sql");
    let trimmed = line.trim_start();
    let looks_like_attribute_or_macro = trimmed.starts_with("#[")
        || trimmed.starts_with("#![")
        || trimmed.starts_with("#include")
        || trimmed.starts_with("#define")
        || trimmed.starts_with("#ifdef")
        || trimmed.starts_with("#ifndef")
        || trimmed.starts_with("#if")
        || trimmed.starts_with("#else")
        || trimmed.starts_with("#elif")
        || trimmed.starts_with("#endif")
        || trimmed.starts_with("#pragma");
    if (is_slash_comment_lang && trimmed.starts_with("//"))
        || (trimmed.starts_with('#')
            && (is_hash_comment_lang || (lang_lower.is_none() && !looks_like_attribute_or_macro)))
        || (lang_lower.as_deref() == Some("sql") && trimmed.starts_with("--"))
    {
        return (
            vec![Span::styled(
                line.to_string(),
                Style::default()
                    .fg(theme.text_muted)
                    .add_modifier(Modifier::ITALIC),
            )],
            theme.surface_code,
        );
    }

    let mut spans = Vec::new();
    let mut index = 0usize;
    let bytes = line.as_bytes();
    while index < line.len() {
        let rest = &line[index..];
        let is_url_slash = index > 0 && bytes[index - 1] == b':';
        if is_slash_comment_lang
            && rest.starts_with("//")
            && !(lang_lower.is_none() && is_url_slash)
        {
            spans.push(Span::styled(
                rest.to_string(),
                Style::default()
                    .fg(theme.text_muted)
                    .add_modifier(Modifier::ITALIC),
            ));
            break;
        }
        let Some(ch) = rest.chars().next() else {
            break;
        };
        if ch == '\'' && is_rust {
            let after_quote = &rest[1..];
            if let Some(end) = rust_char_literal_len(rest) {
                spans.push(Span::styled(
                    rest[..end].to_string(),
                    Style::default().fg(theme.success),
                ));
                index += end;
                continue;
            }
            if let Some(first) = after_quote.chars().next() {
                if first.is_ascii_alphabetic() || first == '_' {
                    let end = 1 + after_quote
                        .find(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                        .unwrap_or(after_quote.len());
                    spans.push(Span::styled(
                        rest[..end].to_string(),
                        Style::default().fg(theme.brand_soft),
                    ));
                    index += end;
                    continue;
                }
            }
            // Stray apostrophe in Rust (not a char literal or lifetime): never start a string span.
            spans.push(Span::styled(
                "'".to_string(),
                Style::default().fg(theme.text_primary),
            ));
            index += 1;
            continue;
        }
        if ch == '"' || ch == '\'' {
            let quote = ch;
            let mut end = ch.len_utf8();
            let mut escaped = false;
            for (offset, next_ch) in rest[end..].char_indices() {
                end += next_ch.len_utf8();
                if escaped {
                    escaped = false;
                } else if next_ch == '\\' {
                    escaped = true;
                } else if next_ch == quote {
                    let _ = offset;
                    break;
                }
            }
            let slice = &rest[..end];
            let after_str = rest[end..].trim_start();
            let color = if is_config && (after_str.starts_with(':') || after_str.starts_with('=')) {
                theme.brand_soft
            } else {
                theme.success
            };
            spans.push(Span::styled(slice.to_string(), Style::default().fg(color)));
            index += end;
            continue;
        }
        if ch.is_ascii_digit() {
            let end = rest
                .find(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '.')
                .unwrap_or(rest.len());
            spans.push(Span::styled(
                rest[..end].to_string(),
                Style::default().fg(theme.warning),
            ));
            index += end;
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '_' {
            let end = rest
                .find(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .unwrap_or(rest.len());
            let word = &rest[..end];
            let after_word = rest[end..].trim_start();
            let style = if is_code_keyword(word) {
                Style::default().fg(theme.brand)
            } else if is_config && (after_word.starts_with(':') || after_word.starts_with('=')) {
                Style::default().fg(theme.brand_soft)
            } else {
                Style::default().fg(theme.text_primary)
            };
            spans.push(Span::styled(word.to_string(), style));
            index += end;
            continue;
        }
        if ch == '#'
            && (is_hash_comment_lang || (lang_lower.is_none() && !looks_like_attribute_or_macro))
            && (index == 0 || bytes[index - 1].is_ascii_whitespace())
        {
            spans.push(Span::styled(
                rest.to_string(),
                Style::default()
                    .fg(theme.text_muted)
                    .add_modifier(Modifier::ITALIC),
            ));
            break;
        }
        let end = rest
            .char_indices()
            .find(|(offset, c)| {
                *offset > 0
                    && (c.is_ascii_alphanumeric() || matches!(c, '_' | '"' | '\'' | '/' | '#'))
            })
            .map(|(offset, _)| offset)
            .unwrap_or(rest.len());
        spans.push(Span::styled(
            rest[..end].to_string(),
            Style::default().fg(theme.text_secondary),
        ));
        index += end;
    }

    if spans.is_empty() {
        spans.push(Span::raw(""));
    }
    (spans, theme.surface_code)
}

fn rust_char_literal_len(rest: &str) -> Option<usize> {
    let inner = rest.strip_prefix('\'')?;
    let first = inner.chars().next()?;
    if first != '\\' {
        if first == '\'' {
            return None;
        }
        let after = &inner[first.len_utf8()..];
        return after.starts_with('\'').then_some(1 + first.len_utf8() + 1);
    }
    let after_slash = &inner[1..];
    let esc = after_slash.chars().next()?;
    match esc {
        'n' | 'r' | 't' | '\\' | '0' | '\'' | '"' => {
            let after_esc = &after_slash[esc.len_utf8()..];
            after_esc
                .starts_with('\'')
                .then_some(2 + esc.len_utf8() + 1)
        }
        'x' => {
            let hex = after_slash.get(1..)?;
            let mut chars = hex.chars();
            let h1 = chars.next()?;
            let h2 = chars.next()?;
            let close = chars.next()?;
            (h1.is_ascii_hexdigit() && h2.is_ascii_hexdigit() && close == '\'')
                .then_some(2 + 1 + 2 + 1)
        }
        'u' => {
            let braced = after_slash.get(1..)?.strip_prefix('{')?;
            let close_brace = braced.find('}')?;
            let digits = &braced[..close_brace];
            let mut hex_count = 0usize;
            for c in digits.chars() {
                if c == '_' {
                    continue;
                }
                if !c.is_ascii_hexdigit() {
                    return None;
                }
                hex_count += 1;
            }
            if !(1..=6).contains(&hex_count) {
                return None;
            }
            let after_brace = &braced[close_brace + 1..];
            after_brace
                .starts_with('\'')
                .then_some(2 + 1 + 1 + close_brace + 1 + 1)
        }
        _ => None,
    }
}

fn is_code_keyword(word: &str) -> bool {
    matches!(
        word,
        "fn" | "let"
            | "mut"
            | "pub"
            | "struct"
            | "enum"
            | "impl"
            | "trait"
            | "async"
            | "await"
            | "return"
            | "if"
            | "else"
            | "match"
            | "for"
            | "in"
            | "while"
            | "loop"
            | "use"
            | "mod"
            | "const"
            | "type"
            | "where"
            | "self"
            | "Self"
            | "function"
            | "export"
            | "import"
            | "from"
            | "class"
            | "interface"
            | "def"
            | "try"
            | "except"
            | "with"
            | "SELECT"
            | "FROM"
            | "WHERE"
            | "INSERT"
            | "UPDATE"
            | "DELETE"
            | "true"
            | "false"
            | "null"
            | "None"
            | "Some"
            | "Ok"
            | "Err"
    )
}

#[cfg(test)]
mod tests {
    use super::super::TerminalAppearance;
    use super::*;
    use crate::config::TuiTheme;
    use unicode_width::UnicodeWidthStr;

    fn text(lines: &[Line<'_>]) -> String {
        lines
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn renders_common_markdown_without_leaking_delimiters() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let lines = render(
            "# Heading\n\n**bold** and *emphasis* with `code`.\n\n- [x] done\n- next\n\n> quote\n\n[docs](https://example.com)",
            theme,
            80,
        );
        let output = text(&lines);

        assert!(output.contains("Heading"));
        assert!(output.contains("bold and emphasis with code."));
        assert!(output.contains("• [✓] done"));
        assert!(output.contains("│ quote"));
        assert!(output.contains("docs (https://example.com)"));
        for delimiter in ["**", "`code`", "]("] {
            assert!(!output.contains(delimiter));
        }
        let bold = lines
            .iter()
            .flat_map(|line| &line.spans)
            .find(|span| span.content == "bold")
            .expect("bold span");
        assert!(bold.style.add_modifier.contains(Modifier::BOLD));
        let emphasis = lines
            .iter()
            .flat_map(|line| &line.spans)
            .find(|span| span.content == "emphasis")
            .expect("emphasis span");
        assert!(emphasis.style.add_modifier.contains(Modifier::ITALIC));
    }

    #[test]
    fn preserves_source_line_breaks_inside_markdown_paragraphs() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let lines = render(
            "《慢下来的下午》\n一句 hello 走了三十秒，\n窗外无事发生，\n风把云推到一边。",
            theme,
            80,
        );

        assert_eq!(
            text(&lines),
            "《慢下来的下午》\n一句 hello 走了三十秒，\n窗外无事发生，\n风把云推到一边。"
        );
    }

    #[test]
    fn preserves_soft_breaks_with_inline_styles_and_list_indentation() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let lines = render(
            "**first line**\nsecond line\n\n- item line one\n  item line two",
            theme,
            80,
        );
        let output = text(&lines);

        assert!(output.contains("first line\nsecond line"));
        assert!(output.contains("• item line one\n  item line two"));
        let first_line = lines
            .iter()
            .flat_map(|line| &line.spans)
            .find(|span| span.content == "first line")
            .expect("styled first line");
        assert!(first_line.style.add_modifier.contains(Modifier::BOLD));
    }

    #[test]
    fn renders_aligned_gfm_tables_with_cjk_display_widths() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let lines = render(
            "| 模块 | 状态 | 耗时 |\n| :--- | :---: | ---: |\n| 终端渲染 | 已完成 | 12ms |\n| Markdown表格 | 进行中 | 140ms |",
            theme,
            60,
        );
        let output = text(&lines);
        assert!(output.contains('┌'));
        assert!(output.contains('├'));
        assert!(output.contains('└'));
        assert!(output.contains("模块"));
        assert!(output.contains("终端渲染"));
        assert!(output.contains("140ms"));

        let table_widths: Vec<usize> = lines
            .iter()
            .map(|line| {
                let s: String = line.spans.iter().map(|sp| sp.content.as_ref()).collect();
                UnicodeWidthStr::width(s.as_str())
            })
            .collect();
        assert!(table_widths
            .iter()
            .all(|w| *w == table_widths[0] && *w <= 60));

        let narrow = render(
            "| VeryLongColumnHeaderName | AnotherLongHeaderName |\n| --- | --- |\n| 非常长的一段中文说明内容测试截断 | second-value |",
            theme,
            32,
        );
        for line in &narrow {
            let s: String = line.spans.iter().map(|sp| sp.content.as_ref()).collect();
            assert!(UnicodeWidthStr::width(s.as_str()) <= 32);
        }
    }

    #[test]
    fn renders_heading_hierarchy_and_inline_code_surfaces() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let lines = render(
            "# Title\n\n## Section\n\n### Subsection\n\nUse `cargo test`.",
            theme,
            60,
        );
        let output = text(&lines);
        assert!(output.contains("Title\n─────"));
        assert!(output.contains("Section"));
        assert!(output.contains("Subsection"));

        let h1 = lines
            .iter()
            .flat_map(|l| &l.spans)
            .find(|s| s.content == "Title")
            .expect("H1 span");
        let h2 = lines
            .iter()
            .flat_map(|l| &l.spans)
            .find(|s| s.content == "Section")
            .expect("H2 span");
        let h3 = lines
            .iter()
            .flat_map(|l| &l.spans)
            .find(|s| s.content == "Subsection")
            .expect("H3 span");
        assert_eq!(h1.style.fg, Some(theme.brand));
        assert_eq!(h2.style.fg, Some(theme.text_primary));
        assert_eq!(h3.style.fg, Some(theme.brand_soft));

        let inline_code = lines
            .iter()
            .flat_map(|l| &l.spans)
            .find(|s| s.content == "cargo test")
            .expect("inline code span");
        assert_eq!(inline_code.style.fg, Some(theme.tool));
        assert_eq!(inline_code.style.bg, Some(theme.surface_code));

        let no_color = Theme::for_appearance(TuiTheme::NoColor, TerminalAppearance::Dark);
        let plain_lines = render("`cargo test`", no_color, 60);
        let plain_code = plain_lines[0]
            .spans
            .iter()
            .find(|s| s.content == "cargo test")
            .unwrap();
        assert_eq!(plain_code.style.bg, Some(Color::Reset));
    }

    #[test]
    fn renders_code_blocks_with_language_header_diff_and_keyword_colors() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let rust_lines = render(
            "```rust\n// comment\nfn main() {\n    let msg = \"ok\";\n}\n```",
            theme,
            60,
        );
        let rust_text = text(&rust_lines);
        assert!(rust_text.contains("╭─ rust "));
        assert!(rust_text.contains("╰───"));
        assert!(!rust_text.contains("╮"));
        let fn_kw = rust_lines
            .iter()
            .flat_map(|l| &l.spans)
            .find(|s| s.content == "fn")
            .expect("fn keyword");
        assert_eq!(fn_kw.style.fg, Some(theme.brand));
        let comment = rust_lines
            .iter()
            .flat_map(|l| &l.spans)
            .find(|s| s.content == "// comment")
            .expect("comment span");
        assert_eq!(comment.style.fg, Some(theme.text_muted));

        let diff_lines = render(
            "```diff\n@@ -1,2 +1,2 @@\n-old_line();\n+new_line();\n```",
            theme,
            60,
        );
        let removed = diff_lines
            .iter()
            .flat_map(|l| &l.spans)
            .find(|s| s.content == "-old_line();")
            .expect("removed line");
        let added = diff_lines
            .iter()
            .flat_map(|l| &l.spans)
            .find(|s| s.content == "+new_line();")
            .expect("added line");
        assert_eq!(removed.style.fg, Some(theme.error));
        assert_eq!(removed.style.bg, Some(theme.surface_diff_del));
        assert_eq!(added.style.fg, Some(theme.success));
        assert_eq!(added.style.bg, Some(theme.surface_diff_add));
    }

    #[test]
    fn renders_gfm_alerts_preserves_inline_html_in_tables_and_highlights_rust_safely() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let alert_lines = render("> [!WARNING]\n> Check bounds carefully.", theme, 60);
        let alert_text = text(&alert_lines);
        assert!(alert_text.contains("WARNING"));
        assert!(alert_text.contains("Check bounds carefully."));

        let table_lines = render(
            "| Type | Formula | Extra | Notes |\n| --- | --- | --- | --- |\n| Vec<T> | $x^2$ | verylongcellvalue | ok |",
            theme,
            40,
        );
        let table_text = text(&table_lines);
        assert!(table_text.contains("Vec<T>"));
        assert!(table_text.contains("$x^2$"));
        for line in &table_lines {
            let line_str: String = line.spans.iter().map(|s| s.content.as_ref()).collect();
            assert!(UnicodeWidthStr::width(line_str.as_str()) <= 40);
        }

        let very_narrow = render(
            "| Type | Formula | Extra | Notes |\n| --- | --- | --- | --- |\n| Vec<T> | $x^2$ | verylongcellvalue | ok |",
            theme,
            16,
        );
        let very_narrow_text = text(&very_narrow);
        assert!(very_narrow_text.contains("Vec<T>"));
        for line in &very_narrow {
            let line_str: String = line.spans.iter().map(|s| s.content.as_ref()).collect();
            assert!(UnicodeWidthStr::width(line_str.as_str()) <= 16);
        }

        let rust_lines = render(
            "```rust\n#[derive(Debug)]\nfn foo<'a>(s: &'a str, c: 'x') -> &'static str { \"ok\" }\n```",
            theme,
            100,
        );
        let attr_span = rust_lines
            .iter()
            .flat_map(|l| &l.spans)
            .find(|s| s.content.contains("#["))
            .expect("attribute span");
        assert_ne!(attr_span.style.fg, Some(theme.text_muted));

        let lifetime_span = rust_lines
            .iter()
            .flat_map(|l| &l.spans)
            .find(|s| s.content == "'a")
            .expect("lifetime span");
        assert_eq!(lifetime_span.style.fg, Some(theme.brand_soft));

        let char_span = rust_lines
            .iter()
            .flat_map(|l| &l.spans)
            .find(|s| s.content == "'x'")
            .expect("char literal span");
        assert_eq!(char_span.style.fg, Some(theme.success));

        let static_span = rust_lines
            .iter()
            .flat_map(|l| &l.spans)
            .find(|s| s.content == "'static")
            .expect("static lifetime");
        assert_eq!(static_span.style.fg, Some(theme.brand_soft));
    }

    #[test]
    fn rust_escaped_single_quote_char_literal_does_not_bleed_into_rest_of_line() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let lines = render(
            "```rust\nlet q = '\\''; let b = '\\\\'; let u = '\\u{4e2d}'; let x = 42;\n```",
            theme,
            120,
        );
        let spans: Vec<&Span<'_>> = lines.iter().flat_map(|l| &l.spans).collect();
        for lit in ["'\\''", "'\\\\'", "'\\u{4e2d}'"] {
            let span = spans
                .iter()
                .find(|s| s.content == lit)
                .unwrap_or_else(|| panic!("missing char literal span {lit}"));
            assert_eq!(span.style.fg, Some(theme.success));
        }
        assert_eq!(
            spans.iter().filter(|s| s.content == "let").count(),
            4,
            "all four `let` keywords must remain highlighted instead of swallowed into a string"
        );
        for s in spans.iter().filter(|s| s.content == "let") {
            assert_eq!(s.style.fg, Some(theme.brand));
        }
        let num = spans.iter().find(|s| s.content == "42").expect("number 42");
        assert_eq!(num.style.fg, Some(theme.warning));
    }

    #[test]
    fn round3_loose_lists_and_block_first_items_preserve_markers() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let loose = render("- First item\n\n- Second item", theme, 80);
        let loose_text: Vec<String> = loose
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect();
        assert!(loose_text.iter().any(|l| l.starts_with("• First item")));
        assert!(loose_text.iter().any(|l| l.starts_with("• Second item")));

        let block_first = render("- ```rust\n  let x = 1;\n  ```", theme, 80);
        let block_text: Vec<String> = block_first
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect();
        assert!(
            block_text
                .iter()
                .any(|l| l.starts_with("• ") && l.contains("rust")),
            "expected list bullet on first block header line: {block_text:?}"
        );
        assert!(block_text.iter().any(|l| l.contains("let x = 1;")));
    }

    #[test]
    fn round3_code_blocks_expand_tabs_normalize_cr_and_scope_slash_comments() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let go_lines = render("```go\n\tfmt.Println(\"hi\")\r\n```", theme, 80);
        for line in &go_lines {
            let text: String = line.spans.iter().map(|s| s.content.as_ref()).collect();
            assert!(!text.contains('\t'), "tab must expand to spaces: {text:?}");
            assert!(!text.contains('\r'), "CR must be stripped: {text:?}");
        }
        assert!(go_lines.iter().any(|l| {
            let text: String = l.spans.iter().map(|s| s.content.as_ref()).collect();
            text.contains("    fmt.Println")
        }));

        let bash_lines = render("```bash\ncurl https://example.com\n```", theme, 80);
        assert!(
            !bash_lines.iter().flat_map(|l| &l.spans).any(
                |s| s.content.contains("//example.com") && s.style.fg == Some(theme.text_muted)
            ),
            "bash URL after `//` must not be highlighted as a comment"
        );

        let py_lines = render("```python\nx = 5 // 2\n```", theme, 80);
        assert!(
            !py_lines
                .iter()
                .flat_map(|l| &l.spans)
                .any(|s| s.content.contains("// 2") && s.style.fg == Some(theme.text_muted)),
            "python floor division `//` must not be highlighted as a comment"
        );

        let plain_lines = render("```\nhttps://example.com\n```", theme, 80);
        assert!(
            !plain_lines.iter().flat_map(|l| &l.spans).any(
                |s| s.content.contains("//example.com") && s.style.fg == Some(theme.text_muted)
            ),
            "untagged code block URL must not be highlighted as a `//` comment"
        );
    }

    #[test]
    fn round3_quotes_and_tables_respect_width_and_reset_backgrounds() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let quoted_h1 = render("> # Heading One\n>\n> ---", theme, 24);
        for line in &quoted_h1 {
            let text: String = line.spans.iter().map(|s| s.content.as_ref()).collect();
            assert!(
                UnicodeWidthStr::width(text.as_str()) <= 24,
                "quoted rule exceeded width: {text:?}"
            );
        }

        let quoted_diff = render("> ```diff\n> +added line\n> ```", theme, 40);
        let quote_prefixes: Vec<_> = quoted_diff
            .iter()
            .filter_map(|l| l.spans.first())
            .filter(|s| s.content.contains('│'))
            .collect();
        assert!(!quote_prefixes.is_empty());
        for span in quote_prefixes {
            assert_eq!(span.style.bg, Some(Color::Reset));
        }

        let header_only_table = render("| H1 | H2 |\n| --- | --- |\n", theme, 40);
        let table_lines: Vec<String> = header_only_table
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect();
        assert!(table_lines.iter().any(|l| l.contains('┌')));
        assert!(table_lines.iter().any(|l| l.contains('└')));
        assert!(
            !table_lines.iter().any(|l| l.contains('├')),
            "0-row table must not draw body divider: {table_lines:?}"
        );

        let emoji_table = render("| Status |\n| --- |\n| ⚠️⚠️⚠️⚠️⚠️ |\n", theme, 16);
        for line in &emoji_table {
            let text: String = line.spans.iter().map(|s| s.content.as_ref()).collect();
            assert!(
                UnicodeWidthStr::width(text.as_str()) <= 16,
                "VS16 emoji table row exceeded width 16: {text:?}"
            );
        }
    }

    #[test]
    fn round4_ordered_block_first_list_quote_html_tabs_and_autolinks() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);

        // 1) Ordered list block-first elements keep continuation aligned with marker width.
        let ord_table = render("10. | A | B |\n    | - | - |\n    | 1 | 2 |", theme, 32);
        let ord_lines: Vec<String> = ord_table
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect();
        let top = ord_lines
            .iter()
            .find(|l| l.contains('┌'))
            .expect("table top");
        let mid = ord_lines
            .iter()
            .find(|l| l.contains('│'))
            .expect("table row");
        assert_eq!(
            top.find('┌').map(|i| display_width(&top[..i])),
            mid.find('│').map(|i| display_width(&mid[..i])),
            "ordered list table header and rows must align vertically: {ord_lines:?}"
        );
        for l in &ord_lines {
            assert!(
                display_width(l) <= 32,
                "ordered table overflowed width: {l:?}"
            );
        }

        // 2) List item with blockquote keeps outer bullet then quote bar.
        let list_quote = render("- > quoted line\n  > second line", theme, 40);
        let lq_lines: Vec<String> = list_quote
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect();
        assert!(
            lq_lines.iter().any(|l| l.starts_with("• │ quoted line")),
            "expected bullet outside quote bar: {lq_lines:?}"
        );
        assert!(
            lq_lines.iter().any(|l| l.starts_with("  │ second line")),
            "expected aligned continuation indent: {lq_lines:?}"
        );

        // 3) Tight list followed by HTML block must break onto a new line.
        let html_list = render(
            "- Summary\n  <details>\n  hi\n  </details>\n\nNext",
            theme,
            40,
        );
        let html_lines: Vec<String> = html_list
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect();
        assert!(
            !html_lines.iter().any(|l| l.contains("Summary<details>")),
            "HTML block must not glue to previous tight list line: {html_lines:?}"
        );

        // 4) Long code-block language truncated within width & narrow table obeys small width.
        let long_lang = render("```rust,no_run,should_panic,extra_long\nx\n```", theme, 16);
        for l in &long_lang {
            let s: String = l.spans.iter().map(|sp| sp.content.as_ref()).collect();
            assert!(
                display_width(&s) <= 16,
                "code header overflowed width 16: {s:?}"
            );
        }
        let narrow_quoted = render("> > > | Col |\n> > > | --- |\n> > > | Value |\n", theme, 10);
        for l in &narrow_quoted {
            let s: String = l.spans.iter().map(|sp| sp.content.as_ref()).collect();
            assert!(
                display_width(&s) <= 10,
                "narrow nested table exceeded width 10: {s:?}"
            );
        }

        // 5) Inline tabs expand, dakuten tables align cleanly, and autolinks do not duplicate URL.
        let inline_tab = text(&render("`a\tb`", theme, 40));
        assert!(
            inline_tab.contains("a    b"),
            "inline tab should expand: {inline_tab:?}"
        );

        let dakuten_table = render("| K | V |\n| - | - |\n| ｶﾞ | ok |\n", theme, 30);
        let d_widths: Vec<usize> = dakuten_table
            .iter()
            .filter(|l| !l.spans.iter().all(|s| s.content.is_empty()))
            .map(|l| {
                display_width(
                    &l.spans
                        .iter()
                        .map(|s| s.content.as_ref())
                        .collect::<String>(),
                )
            })
            .collect();
        assert!(
            d_widths.windows(2).all(|w| w[0] == w[1]),
            "dakuten table misaligned: {d_widths:?}"
        );

        let autolink = text(&render("<https://example.com>", theme, 80));
        assert_eq!(autolink.matches("https://example.com").count(), 1);
    }

    #[test]
    fn round5_no_leading_blank_line_and_no_duplicate_url_links() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let leading_empty_quote = render("> \n\nHello", theme, 40);
        let first_line: String = leading_empty_quote
            .first()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .unwrap_or_default();
        assert!(
            !first_line.is_empty(),
            "empty leading block must not emit a leading blank line: {leading_empty_quote:?}"
        );

        let same_url = text(&render(
            "[https://example.com](https://example.com)",
            theme,
            80,
        ));
        assert_eq!(same_url.matches("https://example.com").count(), 1);

        let titled = text(&render("[Docs](https://example.com)", theme, 80));
        assert!(titled.contains("Docs (https://example.com)"));
    }

    #[test]
    fn round6_table_links_images_and_multiline_link_labels_preserve_urls() {
        let theme = Theme::for_appearance(TuiTheme::Cyan, TerminalAppearance::Dark);
        let table = text(&render(
            "| Name | Target |\n| --- | --- |\n| Docs | [Guide](https://morphz.dev/docs) |\n| Bare | [](https://morphz.dev) |\n| Pic | ![](https://morphz.dev/img.png) |\n",
            theme,
            120,
        ));
        assert!(table.contains("Guide (https://morphz.dev/docs)"), "{table}");
        assert!(table.contains("https://morphz.dev"), "{table}");
        assert!(
            table.contains("image:  (https://morphz.dev/img.png)"),
            "{table}"
        );

        let multiline = text(&render("[foo\nbar](foobar)", theme, 80));
        assert!(multiline.contains("(foobar)"), "{multiline}");
    }
}
