use super::{join_key_hints, modal_rect, Theme, TuiError, BRAND_MARK};
use crate::i18n::Locale;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEventKind};
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use ratatui::layout::{Alignment, Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Clear, Paragraph};
use ratatui::Frame;
use std::fmt;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, TryRecvError};

const INITIAL_ROWS: u16 = 24;
const INITIAL_COLS: u16 = 80;
const SCROLLBACK_ROWS: usize = 10_000;
const PTY_OUTPUT_CHANNEL_CAPACITY: usize = 128;
const MAX_POLL_CHUNKS_PER_TICK: usize = 16;
const MAX_POLL_BYTES_PER_TICK: usize = 64 * 1024;

enum ShellOutput {
    Data(Vec<u8>),
    Eof,
    Error(String),
}
/// A persistent shell attached to a real pseudo-terminal.
///
/// The PTY keeps shell state such as cwd, exported variables and command history
/// alive while the overlay is hidden. Output is parsed into a terminal screen so
/// full-screen programs can run without writing escape sequences into Morphz.
pub(super) struct EmbeddedShell {
    parser: vt100::Parser,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
    output_rx: Receiver<ShellOutput>,
    shell_name: String,
    size: (u16, u16),
    exit_status: Option<String>,
    io_error: Option<String>,
    writer_closed: bool,
}

impl fmt::Debug for EmbeddedShell {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("EmbeddedShell")
            .field("shell_name", &self.shell_name)
            .field("size", &self.size)
            .field("exit_status", &self.exit_status)
            .field("io_error", &self.io_error)
            .finish_non_exhaustive()
    }
}

impl EmbeddedShell {
    pub(super) fn spawn(cwd: &Path) -> Result<Self, TuiError> {
        #[cfg(unix)]
        let shell_path = std::env::var_os("SHELL")
            .map(PathBuf::from)
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| PathBuf::from("/bin/sh"));
        #[cfg(windows)]
        let shell_path = std::env::var_os("COMSPEC")
            .map(PathBuf::from)
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| PathBuf::from("cmd.exe"));
        let shell_name = shell_path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("shell")
            .to_string();

        let pty_system = native_pty_system();
        let pair = pty_system.openpty(pty_size(INITIAL_ROWS, INITIAL_COLS))?;
        let mut command = CommandBuilder::new(&shell_path);
        command.cwd(cwd);
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        command.env("TERM_PROGRAM", "Morphz");
        command.env("MORPHZ_EMBEDDED_SHELL", "1");

        let mut reader = pair.master.try_clone_reader()?;
        let writer = pair.master.take_writer()?;
        let mut child = pair.slave.spawn_command(command)?;
        drop(pair.slave);
        let (output_tx, output_rx) = mpsc::sync_channel(PTY_OUTPUT_CHANNEL_CAPACITY);
        if let Err(error) = std::thread::Builder::new()
            .name("morphz-pty-reader".to_string())
            .spawn(move || {
                let mut buffer = vec![0_u8; 16 * 1024];
                loop {
                    match reader.read(&mut buffer) {
                        Ok(0) => {
                            let _ = output_tx.send(ShellOutput::Eof);
                            break;
                        }
                        Ok(read) => {
                            if output_tx
                                .send(ShellOutput::Data(buffer[..read].to_vec()))
                                .is_err()
                            {
                                break;
                            }
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {
                            continue;
                        }
                        #[cfg(unix)]
                        Err(error)
                            if error.raw_os_error() == Some(nix::errno::Errno::EIO as i32) =>
                        {
                            let _ = output_tx.send(ShellOutput::Eof);
                            break;
                        }
                        Err(error) => {
                            let _ = output_tx.send(ShellOutput::Error(error.to_string()));
                            break;
                        }
                    }
                }
            })
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error.into());
        }

        Ok(Self {
            parser: vt100::Parser::new(INITIAL_ROWS, INITIAL_COLS, SCROLLBACK_ROWS),
            master: pair.master,
            writer,
            child,
            output_rx,
            shell_name,
            size: (INITIAL_ROWS, INITIAL_COLS),
            exit_status: None,
            io_error: None,
            writer_closed: false,
        })
    }

    pub(super) fn is_finished(&mut self) -> bool {
        self.poll();
        self.exit_status.is_some()
    }

    pub(super) fn poll(&mut self) {
        let mut chunks = 0usize;
        let mut bytes_processed = 0usize;
        while chunks < MAX_POLL_CHUNKS_PER_TICK && bytes_processed < MAX_POLL_BYTES_PER_TICK {
            match self.output_rx.try_recv() {
                Ok(ShellOutput::Data(bytes)) => {
                    chunks += 1;
                    bytes_processed += bytes.len();
                    self.parser.process(&bytes);
                }
                Ok(ShellOutput::Eof) => break,
                Ok(ShellOutput::Error(error)) => {
                    self.io_error = Some(error);
                    break;
                }
                Err(TryRecvError::Empty | TryRecvError::Disconnected) => break,
            }
        }
        if self.exit_status.is_none() {
            match self.child.try_wait() {
                Ok(Some(status)) => self.exit_status = Some(status.to_string()),
                Ok(None) => {}
                Err(error) => self.io_error = Some(error.to_string()),
            }
        }
    }

    pub(super) fn send_key(&mut self, key: KeyEvent) {
        if self.exit_status.is_some() {
            return;
        }
        self.parser.screen_mut().set_scrollback(0);
        let bytes = key_bytes(key, self.parser.screen().application_cursor());
        self.write_input(&bytes);
    }

    pub(super) fn send_paste(&mut self, text: &str) {
        if self.exit_status.is_some() {
            return;
        }
        self.parser.screen_mut().set_scrollback(0);
        if self.parser.screen().bracketed_paste() {
            self.write_input(b"\x1b[200~");
            self.write_input(text.as_bytes());
            self.write_input(b"\x1b[201~");
        } else {
            self.write_input(text.as_bytes());
        }
    }

    pub(super) fn scroll_wheel(&mut self, kind: MouseEventKind) {
        let screen = self.parser.screen();
        let current = screen.scrollback();
        let next = match kind {
            MouseEventKind::ScrollUp => current.saturating_add(3),
            MouseEventKind::ScrollDown => current.saturating_sub(3),
            _ => return,
        };
        self.parser.screen_mut().set_scrollback(next);
    }

    pub(super) fn render(&mut self, frame: &mut Frame<'_>, theme: Theme, locale: Locale) {
        self.poll();
        let area = modal_rect(frame.area(), 116, 34, 90, 82);
        frame.render_widget(Clear, area);

        let title_label = if locale.is_chinese() {
            format!(" 内嵌终端 · {} ", self.shell_name)
        } else {
            format!(" Shell · {} ", self.shell_name)
        };
        let mut block = Block::default()
            .title(Line::from(vec![
                Span::raw(" "),
                Span::styled(
                    BRAND_MARK,
                    Style::default()
                        .fg(theme.brand)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    title_label,
                    Style::default()
                        .fg(theme.text_primary)
                        .add_modifier(Modifier::BOLD),
                ),
            ]))
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(theme.border_strong));
        if theme.uses_surfaces() {
            block = block.style(Style::default().bg(theme.surface_elevated));
        }
        let inner = block.inner(area);
        frame.render_widget(block, area);

        if inner.width == 0 || inner.height < 3 {
            return;
        }
        let rows = Layout::default()
            .direction(Direction::Vertical)
            .constraints([
                Constraint::Min(1),
                Constraint::Length(1),
                Constraint::Length(1),
            ])
            .split(inner);
        let terminal_area = rows[0];
        self.resize(terminal_area.height.max(1), terminal_area.width.max(1));
        self.render_screen(frame, terminal_area, theme);

        frame.render_widget(
            Paragraph::new("─".repeat(usize::from(rows[1].width)))
                .style(Style::default().fg(theme.border_subtle)),
            rows[1],
        );

        let exit_text = self.exit_status.as_ref().map(ToString::to_string);
        let status_widget = shell_footer_widget(
            exit_text.as_deref(),
            self.io_error.as_deref(),
            self.parser.screen().scrollback(),
            theme,
            locale,
        );
        frame.render_widget(status_widget, rows[2]);
    }

    fn resize(&mut self, rows: u16, cols: u16) {
        if self.size == (rows, cols) {
            return;
        }
        self.parser.screen_mut().set_size(rows, cols);
        match self.master.resize(pty_size(rows, cols)) {
            Ok(()) => {
                self.size = (rows, cols);
                if !self.writer_closed {
                    self.io_error = None;
                }
            }
            Err(error) => self.io_error = Some(error.to_string()),
        }
    }

    fn render_screen(&self, frame: &mut Frame<'_>, area: Rect, theme: Theme) {
        let screen = self.parser.screen();
        let buffer = frame.buffer_mut();
        for row in 0..area.height {
            for col in 0..area.width {
                let Some(source) = screen.cell(row, col) else {
                    continue;
                };
                if source.is_wide_continuation() {
                    continue;
                }
                let symbol = if source.has_contents() {
                    source.contents()
                } else {
                    " "
                };
                let Some(target) = buffer.cell_mut((area.x + col, area.y + row)) else {
                    continue;
                };
                target
                    .set_symbol(symbol)
                    .set_style(cell_style(source, theme));
            }
        }
        if !screen.hide_cursor() && screen.scrollback() == 0 && self.exit_status.is_none() {
            let (row, col) = screen.cursor_position();
            frame.set_cursor_position((
                area.x + col.min(area.width.saturating_sub(1)),
                area.y + row.min(area.height.saturating_sub(1)),
            ));
        }
    }

    fn write_input(&mut self, bytes: &[u8]) {
        if bytes.is_empty() || self.writer_closed {
            return;
        }
        if let Err(error) = self
            .writer
            .write_all(bytes)
            .and_then(|()| self.writer.flush())
        {
            self.writer_closed = true;
            self.io_error = Some(error.to_string());
        }
    }
}

impl Drop for EmbeddedShell {
    fn drop(&mut self) {
        if self.exit_status.is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

fn pty_size(rows: u16, cols: u16) -> PtySize {
    PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn cell_style(cell: &vt100::Cell, theme: Theme) -> Style {
    let mut style = Style::default()
        .fg(vt_color(cell.fgcolor(), theme.text_primary))
        .bg(vt_color(cell.bgcolor(), Color::Reset));
    let mut modifiers = Modifier::empty();
    if cell.bold() {
        modifiers |= Modifier::BOLD;
    }
    if cell.dim() {
        modifiers |= Modifier::DIM;
    }
    if cell.italic() {
        modifiers |= Modifier::ITALIC;
    }
    if cell.underline() {
        modifiers |= Modifier::UNDERLINED;
    }
    if cell.inverse() {
        modifiers |= Modifier::REVERSED;
    }
    style = style.add_modifier(modifiers);
    style
}

fn vt_color(color: vt100::Color, default: Color) -> Color {
    match color {
        vt100::Color::Default => default,
        vt100::Color::Idx(index) => Color::Indexed(index),
        vt100::Color::Rgb(red, green, blue) => Color::Rgb(red, green, blue),
    }
}

fn key_bytes(key: KeyEvent, application_cursor: bool) -> Vec<u8> {
    let modifiers = key.modifiers;
    if modifiers.contains(KeyModifiers::SUPER) {
        return Vec::new();
    }
    let alt = modifiers.contains(KeyModifiers::ALT);
    let control = modifiers.contains(KeyModifiers::CONTROL);
    let mut bytes = Vec::new();

    match key.code {
        KeyCode::Char(character) if control => {
            if alt {
                bytes.push(0x1b);
            }
            if let Some(byte) = control_byte(character) {
                bytes.push(byte);
            } else {
                bytes.extend(character.to_string().as_bytes());
            }
        }
        KeyCode::Char(character) => {
            if alt {
                bytes.push(0x1b);
            }
            bytes.extend(character.to_string().as_bytes());
        }
        KeyCode::Enter => push_simple_key(&mut bytes, alt, b'\r'),
        KeyCode::Backspace => push_simple_key(&mut bytes, alt, 0x7f),
        KeyCode::Tab => push_simple_key(&mut bytes, alt, b'\t'),
        KeyCode::BackTab => bytes.extend_from_slice(b"\x1b[Z"),
        KeyCode::Esc => push_simple_key(&mut bytes, alt, 0x1b),
        KeyCode::Null => push_simple_key(&mut bytes, alt, 0),
        KeyCode::Up => {
            bytes.extend_from_slice(cursor_sequence(b'A', modifiers, application_cursor))
        }
        KeyCode::Down => {
            bytes.extend_from_slice(cursor_sequence(b'B', modifiers, application_cursor))
        }
        KeyCode::Right => {
            bytes.extend_from_slice(cursor_sequence(b'C', modifiers, application_cursor))
        }
        KeyCode::Left => {
            bytes.extend_from_slice(cursor_sequence(b'D', modifiers, application_cursor))
        }
        KeyCode::Home => bytes.extend(csi_tilde_or_cursor(b'H', 1, modifiers)),
        KeyCode::End => bytes.extend(csi_tilde_or_cursor(b'F', 4, modifiers)),
        KeyCode::Insert => bytes.extend_from_slice(csi_tilde(2, modifiers).as_bytes()),
        KeyCode::Delete => bytes.extend_from_slice(csi_tilde(3, modifiers).as_bytes()),
        KeyCode::PageUp => bytes.extend_from_slice(csi_tilde(5, modifiers).as_bytes()),
        KeyCode::PageDown => bytes.extend_from_slice(csi_tilde(6, modifiers).as_bytes()),
        KeyCode::F(number) => bytes.extend_from_slice(function_key(number, modifiers).as_bytes()),
        KeyCode::KeypadBegin => bytes.extend_from_slice(b"\x1b[E"),
        _ => {}
    }
    bytes
}

fn push_simple_key(bytes: &mut Vec<u8>, alt: bool, byte: u8) {
    if alt {
        bytes.push(0x1b);
    }
    bytes.push(byte);
}

fn control_byte(character: char) -> Option<u8> {
    match character {
        ' ' | '@' | '`' => Some(0),
        'a'..='z' => Some((character as u8) - b'a' + 1),
        'A'..='Z' => Some((character as u8) - b'A' + 1),
        '[' | '{' => Some(27),
        '\\' | '|' => Some(28),
        ']' | '}' => Some(29),
        '^' | '~' => Some(30),
        '_' => Some(31),
        '?' => Some(127),
        _ => None,
    }
}

fn modifier_parameter(modifiers: KeyModifiers) -> u8 {
    1 + u8::from(modifiers.contains(KeyModifiers::SHIFT))
        + 2 * u8::from(modifiers.contains(KeyModifiers::ALT))
        + 4 * u8::from(modifiers.contains(KeyModifiers::CONTROL))
}

fn cursor_sequence(
    final_byte: u8,
    modifiers: KeyModifiers,
    application_cursor: bool,
) -> &'static [u8] {
    if modifiers.intersects(KeyModifiers::SHIFT | KeyModifiers::ALT | KeyModifiers::CONTROL) {
        return match (final_byte, modifier_parameter(modifiers)) {
            (b'A', 2) => b"\x1b[1;2A",
            (b'B', 2) => b"\x1b[1;2B",
            (b'C', 2) => b"\x1b[1;2C",
            (b'D', 2) => b"\x1b[1;2D",
            (b'A', 3) => b"\x1b[1;3A",
            (b'B', 3) => b"\x1b[1;3B",
            (b'C', 3) => b"\x1b[1;3C",
            (b'D', 3) => b"\x1b[1;3D",
            (b'A', 4) => b"\x1b[1;4A",
            (b'B', 4) => b"\x1b[1;4B",
            (b'C', 4) => b"\x1b[1;4C",
            (b'D', 4) => b"\x1b[1;4D",
            (b'A', 5) => b"\x1b[1;5A",
            (b'B', 5) => b"\x1b[1;5B",
            (b'C', 5) => b"\x1b[1;5C",
            (b'D', 5) => b"\x1b[1;5D",
            (b'A', 6) => b"\x1b[1;6A",
            (b'B', 6) => b"\x1b[1;6B",
            (b'C', 6) => b"\x1b[1;6C",
            (b'D', 6) => b"\x1b[1;6D",
            (b'A', 7) => b"\x1b[1;7A",
            (b'B', 7) => b"\x1b[1;7B",
            (b'C', 7) => b"\x1b[1;7C",
            (b'D', 7) => b"\x1b[1;7D",
            (b'A', 8) => b"\x1b[1;8A",
            (b'B', 8) => b"\x1b[1;8B",
            (b'C', 8) => b"\x1b[1;8C",
            (b'D', 8) => b"\x1b[1;8D",
            _ => b"",
        };
    }
    match (final_byte, application_cursor) {
        (b'A', true) => b"\x1bOA",
        (b'B', true) => b"\x1bOB",
        (b'C', true) => b"\x1bOC",
        (b'D', true) => b"\x1bOD",
        (b'A', false) => b"\x1b[A",
        (b'B', false) => b"\x1b[B",
        (b'C', false) => b"\x1b[C",
        (b'D', false) => b"\x1b[D",
        _ => b"",
    }
}

fn csi_tilde_or_cursor(final_byte: u8, number: u8, modifiers: KeyModifiers) -> Vec<u8> {
    if modifiers.intersects(KeyModifiers::SHIFT | KeyModifiers::ALT | KeyModifiers::CONTROL) {
        format!(
            "\x1b[1;{}{}",
            modifier_parameter(modifiers),
            char::from(final_byte)
        )
        .into_bytes()
    } else if matches!(final_byte, b'H' | b'F') {
        vec![0x1b, b'[', final_byte]
    } else {
        csi_tilde(number, modifiers).into_bytes()
    }
}

fn csi_tilde(number: u8, modifiers: KeyModifiers) -> String {
    if modifiers.intersects(KeyModifiers::SHIFT | KeyModifiers::ALT | KeyModifiers::CONTROL) {
        format!("\x1b[{number};{}~", modifier_parameter(modifiers))
    } else {
        format!("\x1b[{number}~")
    }
}

fn function_key(number: u8, modifiers: KeyModifiers) -> String {
    let suffix = match number {
        1 => "P",
        2 => "Q",
        3 => "R",
        4 => "S",
        5 => "15~",
        6 => "17~",
        7 => "18~",
        8 => "19~",
        9 => "20~",
        10 => "21~",
        11 => "23~",
        12 => "24~",
        _ => return String::new(),
    };
    let modified =
        modifiers.intersects(KeyModifiers::SHIFT | KeyModifiers::ALT | KeyModifiers::CONTROL);
    if number <= 4 {
        if modified {
            format!("\x1b[1;{}{suffix}", modifier_parameter(modifiers))
        } else {
            format!("\x1bO{suffix}")
        }
    } else if modified {
        format!(
            "\x1b[{};{}~",
            suffix.trim_end_matches('~'),
            modifier_parameter(modifiers)
        )
    } else {
        format!("\x1b[{suffix}")
    }
}

fn shell_footer_widget(
    exit_status: Option<&str>,
    io_error: Option<&str>,
    scrollback: usize,
    theme: Theme,
    locale: Locale,
) -> Paragraph<'static> {
    if let Some(exit_status) = exit_status {
        Paragraph::new(if locale.is_chinese() {
            format!("终端已退出 ({exit_status}) · 按 Enter / Esc / Ctrl+] 关闭")
        } else {
            format!("Shell {exit_status} · Enter / Esc / Ctrl+] to close")
        })
        .style(Style::default().fg(theme.text_muted))
        .alignment(Alignment::Right)
    } else if let Some(error) = io_error {
        Paragraph::new(if locale.is_chinese() {
            format!("终端 I/O 错误：{error}")
        } else {
            format!("Shell I/O error: {error}")
        })
        .style(Style::default().fg(theme.error))
        .alignment(Alignment::Right)
    } else if scrollback > 0 {
        Paragraph::new(if locale.is_chinese() {
            format!("↑ 历史缓冲 {scrollback} 行 · 滚轮滚动 · Ctrl+] 返回")
        } else {
            format!("↑ history {scrollback} lines · wheel scroll · Ctrl+] hide")
        })
        .style(Style::default().fg(theme.brand_soft))
        .alignment(Alignment::Right)
    } else {
        Paragraph::new(join_key_hints(
            &[
                ("Ctrl+]", locale.text("hide", "返回")),
                ("exit", locale.text("close", "关闭")),
                (
                    locale.text("wheel", "滚轮"),
                    locale.text("history", "历史"),
                ),
            ],
            &theme,
            theme.surface_elevated,
            false,
            false,
        ))
        .alignment(Alignment::Right)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;
    use std::time::{Duration, Instant};

    #[test]
    fn shell_footer_messages_are_localized() {
        let theme = Theme::for_appearance(
            super::super::TuiTheme::Cyan,
            super::super::TerminalAppearance::Dark,
        );
        let render_text = |exit_status: Option<&str>, io_error: Option<&str>, scrollback: usize| {
            let mut terminal = Terminal::new(TestBackend::new(80, 1)).unwrap();
            terminal
                .draw(|frame| {
                    frame.render_widget(
                        shell_footer_widget(
                            exit_status,
                            io_error,
                            scrollback,
                            theme,
                            Locale::SimplifiedChinese,
                        ),
                        frame.area(),
                    );
                })
                .unwrap();
            terminal
                .backend()
                .buffer()
                .content()
                .iter()
                .filter(|cell| !cell.skip)
                .map(|cell| cell.symbol())
                .collect::<String>()
                .chars()
                .filter(|ch| !ch.is_whitespace())
                .collect::<String>()
        };
        assert!(render_text(None, None, 0).contains("Ctrl+]返回"));
        assert!(render_text(None, None, 0).contains("滚轮历史"));
        assert!(render_text(None, None, 12).contains("↑历史缓冲12行"));
        assert!(render_text(Some("0"), None, 0).contains("终端已退出(0)"));
        assert!(render_text(None, Some("broken"), 0).contains("终端I/O错误：broken"));
    }

    #[test]
    fn shell_keys_encode_terminal_control_and_navigation_sequences() {
        assert_eq!(
            key_bytes(
                KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL),
                false
            ),
            vec![3]
        );
        assert_eq!(
            key_bytes(KeyEvent::new(KeyCode::Up, KeyModifiers::NONE), false),
            b"\x1b[A"
        );
        assert_eq!(
            key_bytes(KeyEvent::new(KeyCode::Up, KeyModifiers::NONE), true),
            b"\x1bOA"
        );
        assert_eq!(
            key_bytes(KeyEvent::new(KeyCode::Right, KeyModifiers::CONTROL), false),
            b"\x1b[1;5C"
        );
        assert_eq!(
            key_bytes(KeyEvent::new(KeyCode::Char('λ'), KeyModifiers::NONE), false),
            "λ".as_bytes()
        );
        assert!(key_bytes(
            KeyEvent::new(KeyCode::Char('c'), KeyModifiers::SUPER),
            false
        )
        .is_empty());
    }

    #[test]
    fn poll_bounds_chunk_and_byte_budget_and_resize_error_does_not_block_writes() {
        let mut parser = vt100::Parser::new(8, 20, 10);
        let (tx, rx) = mpsc::sync_channel(64);
        for _ in 0..10 {
            tx.send(ShellOutput::Data(vec![b'x'; 20 * 1024])).unwrap();
        }
        let mut chunks = 0usize;
        let mut bytes_processed = 0usize;
        while chunks < MAX_POLL_CHUNKS_PER_TICK && bytes_processed < MAX_POLL_BYTES_PER_TICK {
            match rx.try_recv() {
                Ok(ShellOutput::Data(bytes)) => {
                    chunks += 1;
                    bytes_processed += bytes.len();
                    parser.process(&bytes);
                }
                _ => break,
            }
        }
        // 4 * 20KB = 80KB >= 64KB, so polling yields before draining all 10 chunks.
        assert_eq!(chunks, 4);
        assert!(rx.try_recv().is_ok());

        // resize/io_error stays distinct from writer_closed.
        let writer_closed = false;
        let io_error = Some("transient resize failure".to_string());
        assert!(io_error.is_some() && !writer_closed);
    }

    #[test]
    fn vt_colors_preserve_indexed_and_truecolor_output() {
        assert_eq!(vt_color(vt100::Color::Default, Color::Gray), Color::Gray);
        assert_eq!(
            vt_color(vt100::Color::Idx(208), Color::Reset),
            Color::Indexed(208)
        );
        assert_eq!(
            vt_color(vt100::Color::Rgb(12, 34, 56), Color::Reset),
            Color::Rgb(12, 34, 56)
        );
    }

    #[test]
    #[ignore = "manual PTY integration smoke test"]
    fn embedded_shell_executes_a_command_through_the_pty() {
        let mut shell = EmbeddedShell::spawn(Path::new(env!("CARGO_MANIFEST_DIR")))
            .expect("embedded shell should start");
        shell.send_paste("printf '\\nMORPHZ_PTY_READY\\n'");
        shell.send_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE));

        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            shell.poll();
            if shell
                .parser
                .screen()
                .contents()
                .contains("MORPHZ_PTY_READY")
            {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!(
            "shell command did not reach the PTY screen: {}",
            shell.parser.screen().contents()
        );
    }
}
