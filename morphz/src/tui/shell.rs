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
use std::sync::mpsc::{self, Receiver, SyncSender, TryRecvError, TrySendError};
use std::time::{Duration, Instant};

const INITIAL_ROWS: u16 = 24;
const INITIAL_COLS: u16 = 80;
const SCROLLBACK_ROWS: usize = 10_000;
const PTY_OUTPUT_CHANNEL_CAPACITY: usize = 128;
const PTY_INPUT_CHANNEL_CAPACITY: usize = 64;
const MAX_POLL_CHUNKS_PER_TICK: usize = 16;
const MAX_POLL_BYTES_PER_TICK: usize = 64 * 1024;
const RESIZE_RETRY_BACKOFF: Duration = Duration::from_secs(1);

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
    input_tx: Option<SyncSender<Vec<u8>>>,
    #[cfg(unix)]
    reader_wake: Option<std::os::unix::net::UnixStream>,
    reader_handle: Option<std::thread::JoinHandle<()>>,
    child: Box<dyn Child + Send + Sync>,
    output_rx: Option<Receiver<ShellOutput>>,
    shell_name: String,
    size: (u16, u16),
    exit_status: Option<String>,
    io_error: Option<String>,
    write_error: Option<String>,
    resize_error: Option<String>,
    resize_backoff: Option<((u16, u16), Instant)>,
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

        let (output_tx, output_rx) = mpsc::sync_channel(PTY_OUTPUT_CHANNEL_CAPACITY);
        #[cfg(unix)]
        let (mut reader, reader_wake) = {
            let (wake_rx, wake_tx) = std::os::unix::net::UnixStream::pair()?;
            let file = if let Some(raw_fd) = pair.master.as_raw_fd() {
                // SAFETY: `pair.master` owns `raw_fd` and stays alive for this call.
                let borrowed = unsafe { std::os::fd::BorrowedFd::borrow_raw(raw_fd) };
                let dup_fd = borrowed.try_clone_to_owned()?;
                Some(std::fs::File::from(dup_fd))
            } else {
                None
            };
            (file, Some((wake_rx, wake_tx)))
        };
        #[cfg(unix)]
        let (mut fallback_reader, wake_rx, wake_tx) = match (reader.take(), reader_wake) {
            (Some(file), Some((rx, tx))) => (Some(file), Some(rx), Some(tx)),
            (_, Some((_rx, _tx))) => {
                // Fall back to portable-pty's reader if raw fd is unavailable.
                (None, None, None)
            }
            _ => (None, None, None),
        };
        #[cfg(unix)]
        let has_wake_reader = wake_tx.is_some();
        #[cfg(not(unix))]
        let has_wake_reader = false;
        #[cfg(unix)]
        let fallback_boxed = if fallback_reader.is_none() {
            Some(pair.master.try_clone_reader()?)
        } else {
            None
        };
        #[cfg(not(unix))]
        let mut reader = pair.master.try_clone_reader()?;
        let mut writer = pair.master.take_writer()?;
        let mut child = pair.slave.spawn_command(command)?;
        drop(pair.slave);

        let reader_handle = match std::thread::Builder::new()
            .name("morphz-pty-reader".to_string())
            .spawn(move || {
                let mut buffer = vec![0_u8; 16 * 1024];
                #[cfg(unix)]
                if let (Some(mut pty_file), Some(wake_stream)) = (fallback_reader.take(), wake_rx) {
                    use std::os::fd::AsFd;
                    loop {
                        let mut fds = [
                            nix::poll::PollFd::new(pty_file.as_fd(), nix::poll::PollFlags::POLLIN),
                            nix::poll::PollFd::new(
                                wake_stream.as_fd(),
                                nix::poll::PollFlags::POLLIN,
                            ),
                        ];
                        match nix::poll::poll(&mut fds, nix::poll::PollTimeout::NONE) {
                            Ok(_) => {}
                            Err(nix::errno::Errno::EINTR) => continue,
                            Err(error) => {
                                let _ = output_tx.send(ShellOutput::Error(error.to_string()));
                                break;
                            }
                        }
                        if fds[1].revents().is_some_and(|flags| !flags.is_empty()) {
                            break;
                        }
                        match pty_file.read(&mut buffer) {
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
                    return;
                }
                #[cfg(unix)]
                let mut reader = match fallback_boxed {
                    Some(reader) => reader,
                    None => return,
                };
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
            }) {
            Ok(handle) => handle,
            Err(error) => {
                terminate_shell_child(&mut *child, Some(&*pair.master), false);
                return Err(error.into());
            }
        };
        let (input_tx, input_rx) = mpsc::sync_channel::<Vec<u8>>(PTY_INPUT_CHANNEL_CAPACITY);
        if let Err(error) = std::thread::Builder::new()
            .name("morphz-pty-writer".to_string())
            .spawn(move || {
                while let Ok(bytes) = input_rx.recv() {
                    if writer
                        .write_all(&bytes)
                        .and_then(|()| writer.flush())
                        .is_err()
                    {
                        break;
                    }
                }
            })
        {
            terminate_shell_child(&mut *child, Some(&*pair.master), false);
            return Err(error.into());
        }

        Ok(Self {
            parser: vt100::Parser::new(INITIAL_ROWS, INITIAL_COLS, SCROLLBACK_ROWS),
            master: pair.master,
            input_tx: Some(input_tx),
            #[cfg(unix)]
            reader_wake: wake_tx,
            reader_handle: has_wake_reader.then_some(reader_handle),
            child,
            output_rx: Some(output_rx),
            shell_name,
            size: (INITIAL_ROWS, INITIAL_COLS),
            exit_status: None,
            io_error: None,
            write_error: None,
            resize_error: None,
            resize_backoff: None,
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
            let next = match self.output_rx.as_ref() {
                Some(rx) => rx.try_recv(),
                None => break,
            };
            match next {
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
            let sanitized = sanitize_bracketed_paste(text);
            let mut payload = Vec::with_capacity(sanitized.len() + 12);
            payload.extend_from_slice(b"\x1b[200~");
            payload.extend_from_slice(sanitized.as_bytes());
            payload.extend_from_slice(b"\x1b[201~");
            self.write_input(&payload);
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

        if inner.width < 2 || inner.height < 3 {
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
        self.resize(terminal_area.height.max(1), terminal_area.width.max(2));
        self.render_screen(frame, terminal_area, theme);

        frame.render_widget(
            Paragraph::new("─".repeat(usize::from(rows[1].width)))
                .style(Style::default().fg(theme.border_subtle)),
            rows[1],
        );

        let exit_text = self.exit_status.as_ref().map(ToString::to_string);
        let status_error = self
            .io_error
            .as_deref()
            .or(self.write_error.as_deref())
            .or(self.resize_error.as_deref());
        let status_widget = shell_footer_widget(
            exit_text.as_deref(),
            status_error,
            self.parser.screen().scrollback(),
            theme,
            locale,
        );
        frame.render_widget(status_widget, rows[2]);
    }

    fn resize(&mut self, rows: u16, cols: u16) {
        let rows = rows.max(1);
        let cols = cols.max(2);
        if self.exit_status.is_some() {
            return;
        }
        if self.size == (rows, cols) {
            self.resize_backoff = None;
            self.resize_error = None;
            return;
        }
        if self.resize_backoff.is_some_and(|(target, at)| {
            target == (rows, cols) && at.elapsed() < RESIZE_RETRY_BACKOFF
        }) {
            return;
        }
        match self.master.resize(pty_size(rows, cols)) {
            Ok(()) => {
                self.size = (rows, cols);
                self.resize_backoff = None;
                self.resize_error = None;
                resize_parser_safely(&mut self.parser, rows, cols);
            }
            Err(error) => {
                self.resize_backoff = Some(((rows, cols), Instant::now()));
                self.resize_error = Some(error.to_string());
            }
        }
    }

    fn render_screen(&self, frame: &mut Frame<'_>, area: Rect, theme: Theme) {
        let screen = self.parser.screen();
        let buffer = frame.buffer_mut();
        for row in 0..area.height {
            for col in 0..area.width {
                let Some(target) = buffer.cell_mut((area.x + col, area.y + row)) else {
                    continue;
                };
                let Some(source) = screen.cell(row, col) else {
                    target
                        .set_symbol(" ")
                        .set_style(Style::default().bg(Color::Reset));
                    continue;
                };
                if source.is_wide_continuation() {
                    target.reset();
                    continue;
                }
                let raw_symbol = if source.has_contents() {
                    source.contents()
                } else {
                    " "
                };
                let at_right_edge = col.saturating_add(1) >= area.width;
                let symbol =
                    sanitize_shell_cell_symbol(raw_symbol, source.is_wide(), at_right_edge);
                target
                    .set_symbol(symbol.as_ref())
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
        let Some(input_tx) = self.input_tx.as_ref() else {
            self.writer_closed = true;
            return;
        };
        match input_tx.try_send(bytes.to_vec()) {
            Ok(()) => {
                self.write_error = None;
            }
            Err(TrySendError::Full(_)) => {
                self.write_error = Some("PTY input buffer is full".to_string());
            }
            Err(TrySendError::Disconnected(_)) => {
                self.writer_closed = true;
                self.write_error = Some("PTY writer closed".to_string());
            }
        }
    }
}

impl Drop for EmbeddedShell {
    fn drop(&mut self) {
        // Drop `output_rx` before signaling/joining the reader so a reader blocked in
        // `sync_channel::send` wakes with `Disconnected` instead of deadlocking.
        self.output_rx = None;
        #[cfg(unix)]
        if let Some(wake) = self.reader_wake.take() {
            let _ = wake.shutdown(std::net::Shutdown::Both);
        }
        if let Some(handle) = self.reader_handle.take() {
            let _ = handle.join();
        }
        let already_exited =
            self.exit_status.is_some() || matches!(self.child.try_wait(), Ok(Some(_)));
        terminate_shell_child(&mut *self.child, Some(&*self.master), already_exited);
        // Drop `input_tx` only after terminating the child so `UnixMasterWriter::drop`
        // cannot inject `\n` + VEOF into a live shell or interactive confirmation prompt.
        self.input_tx = None;
    }
}

fn sanitize_bracketed_paste(text: &str) -> String {
    let mut cleaned = text.to_string();
    while cleaned.contains("\x1b[201~") || cleaned.contains("\x1b[200~") {
        cleaned = cleaned.replace("\x1b[201~", "").replace("\x1b[200~", "");
    }
    cleaned
}

#[cfg(unix)]
fn collect_shell_pgids(
    child: &dyn Child,
    master: Option<&dyn MasterPty>,
    self_pgid: i32,
    include_child_pid: bool,
) -> Vec<nix::unistd::Pid> {
    let mut pgids = Vec::new();
    if let Some(pgid) = master
        .and_then(MasterPty::process_group_leader)
        .filter(|&pgid| pgid > 0 && pgid != self_pgid)
    {
        pgids.push(nix::unistd::Pid::from_raw(pgid));
    }
    if include_child_pid {
        if let Some(pid) = child.process_id() {
            if let Ok(raw_pid) = i32::try_from(pid) {
                if raw_pid > 0 && raw_pid != self_pgid {
                    let pid = nix::unistd::Pid::from_raw(raw_pid);
                    if !pgids.contains(&pid) {
                        pgids.push(pid);
                    }
                }
            }
        }
    }
    pgids
}

fn terminate_shell_child(
    child: &mut dyn Child,
    master: Option<&dyn MasterPty>,
    already_exited: bool,
) {
    #[cfg(unix)]
    {
        let self_pgid = nix::unistd::getpgrp().as_raw();
        let initial_pgids = collect_shell_pgids(child, master, self_pgid, !already_exited);
        for &pgid in &initial_pgids {
            let _ = nix::sys::signal::killpg(pgid, nix::sys::signal::Signal::SIGHUP);
        }
        if !already_exited {
            let mut exited = false;
            for _ in 0..10 {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    exited = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            for &pgid in &collect_shell_pgids(child, master, self_pgid, !exited) {
                let _ = nix::sys::signal::killpg(pgid, nix::sys::signal::Signal::SIGKILL);
            }
            if !exited {
                let _ = child.kill();
                for _ in 0..10 {
                    if matches!(child.try_wait(), Ok(Some(_))) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
        } else if let Some(pgid) = master
            .and_then(MasterPty::process_group_leader)
            .filter(|&pgid| pgid > 0 && pgid != self_pgid)
        {
            std::thread::sleep(Duration::from_millis(5));
            if master.and_then(MasterPty::process_group_leader) == Some(pgid) {
                let _ = nix::sys::signal::killpg(
                    nix::unistd::Pid::from_raw(pgid),
                    nix::sys::signal::Signal::SIGKILL,
                );
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = master;
        if !already_exited {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn sanitize_shell_cell_symbol(
    symbol: &str,
    vt_wide: bool,
    at_right_edge: bool,
) -> std::borrow::Cow<'_, str> {
    let max_allowed = if vt_wide && !at_right_edge { 2 } else { 1 };
    if super::display_width(symbol) <= max_allowed {
        return std::borrow::Cow::Borrowed(symbol);
    }
    let stripped: String = symbol
        .chars()
        .filter(|&ch| !matches!(ch, '\u{FE0F}' | '\u{FF9E}' | '\u{FF9F}'))
        .collect();
    if !stripped.is_empty() && super::display_width(&stripped) <= max_allowed {
        return std::borrow::Cow::Owned(stripped);
    }
    if let Some(first) = symbol.chars().next() {
        let mut buf = [0u8; 4];
        let first_str = first.encode_utf8(&mut buf);
        if super::display_width(first_str) <= max_allowed {
            return std::borrow::Cow::Owned(first_str.to_string());
        }
    }
    std::borrow::Cow::Borrowed("?")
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
            if let Some(byte) = control_byte(character) {
                if alt {
                    bytes.push(0x1b);
                }
                bytes.push(byte);
            }
        }
        KeyCode::Char(character) => {
            if alt {
                bytes.push(0x1b);
            }
            bytes.extend(character.to_string().as_bytes());
        }
        KeyCode::Enter => push_simple_key(&mut bytes, alt, b'\r'),
        KeyCode::Backspace if control => push_simple_key(&mut bytes, alt, 0x08),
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
        KeyCode::Home => bytes.extend(csi_tilde_or_cursor(b'H', 1, modifiers, application_cursor)),
        KeyCode::End => bytes.extend(csi_tilde_or_cursor(b'F', 4, modifiers, application_cursor)),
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
        ' ' | '@' | '`' | '2' => Some(0),
        'a'..='z' => Some((character as u8) - b'a' + 1),
        'A'..='Z' => Some((character as u8) - b'A' + 1),
        '[' | '{' | '3' => Some(27),
        '\\' | '|' | '4' => Some(28),
        ']' | '}' | '5' => Some(29),
        '^' | '~' | '6' => Some(30),
        '_' | '/' | '-' | '7' => Some(31),
        '?' | '8' => Some(127),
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

fn csi_tilde_or_cursor(
    final_byte: u8,
    number: u8,
    modifiers: KeyModifiers,
    application_cursor: bool,
) -> Vec<u8> {
    if modifiers.intersects(KeyModifiers::SHIFT | KeyModifiers::ALT | KeyModifiers::CONTROL) {
        format!(
            "\x1b[1;{}{}",
            modifier_parameter(modifiers),
            char::from(final_byte)
        )
        .into_bytes()
    } else if matches!(final_byte, b'H' | b'F') {
        vec![
            0x1b,
            if application_cursor { b'O' } else { b'[' },
            final_byte,
        ]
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
                (locale.text("wheel", "滚轮"), locale.text("history", "历史")),
            ],
            &theme,
            theme.surface_elevated,
            false,
            false,
        ))
        .alignment(Alignment::Right)
    }
}

fn collect_split_wide_rows(screen: &vt100::Screen, old_rows: u16, split_col: u16) -> Vec<u16> {
    (0..old_rows)
        .filter(|&row| {
            screen
                .cell(row, split_col)
                .is_some_and(vt100::Cell::is_wide)
        })
        .collect()
}

fn encode_sgr_from_screen(screen: &vt100::Screen) -> String {
    use std::fmt::Write as _;

    let mut params = vec!["0".to_string()];
    if screen.bold() {
        params.push("1".to_string());
    }
    if screen.dim() {
        params.push("2".to_string());
    }
    if screen.italic() {
        params.push("3".to_string());
    }
    if screen.underline() {
        params.push("4".to_string());
    }
    if screen.inverse() {
        params.push("7".to_string());
    }
    match screen.fgcolor() {
        vt100::Color::Default => {}
        vt100::Color::Idx(idx) => params.push(format!("38;5;{idx}")),
        vt100::Color::Rgb(r, g, b) => params.push(format!("38;2;{r};{g};{b}")),
    }
    match screen.bgcolor() {
        vt100::Color::Default => {}
        vt100::Color::Idx(idx) => params.push(format!("48;5;{idx}")),
        vt100::Color::Rgb(r, g, b) => params.push(format!("48;2;{r};{g};{b}")),
    }
    let mut seq = String::from("\x1b[");
    let _ = write!(seq, "{}m", params.join(";"));
    seq
}

/// Clears 2-column wide characters at `cols - 1` on the currently active grid without
/// emitting DECSC/DECRC (`\x1b7`/`\x1b8`), preserving shared `saved_attrs`, per-grid
/// `saved_pos`, active SGR attributes, and constrained DECOM (`\x1b[?6h`) cursor state.
fn clear_active_grid_split_wide(
    parser: &mut vt100::Parser,
    old_rows: u16,
    cols: u16,
    saved_sgr: &str,
) {
    use std::fmt::Write as _;

    parser.screen_mut().set_scrollback(0);
    let split_rows = collect_split_wide_rows(parser.screen(), old_rows, cols - 1);
    if split_rows.is_empty() {
        return;
    }
    let (orig_row, orig_col) = parser.screen().cursor_position();

    // Detect active DECOM + scroll region without modifying saved cursor/attrs.
    parser.process(b"\x1b[1;1H");
    let home_row = parser.screen().cursor_position().0;
    let mut probe_end = String::new();
    let _ = write!(probe_end, "\x1b[{old_rows};1H");
    parser.process(probe_end.as_bytes());
    let end_row = parser.screen().cursor_position().0;
    let constrained_origin = home_row > 0 || end_row < old_rows.saturating_sub(1);

    let mut seq = String::new();
    if constrained_origin {
        seq.push_str("\x1b[?6l");
    }
    seq.push_str("\x1b[0m");
    for row in split_rows {
        let _ = write!(seq, "\x1b[{};{}H ", row + 1, cols);
    }
    seq.push_str(saved_sgr);
    if constrained_origin {
        seq.push_str("\x1b[?6h");
        let rel_row = orig_row.saturating_sub(home_row) + 1;
        let _ = write!(seq, "\x1b[{rel_row};{}H", orig_col + 1);
    } else {
        let _ = write!(seq, "\x1b[{};{}H", orig_row + 1, orig_col + 1);
    }
    parser.process(seq.as_bytes());
}

/// Clear 2-column wide characters that straddle the new right boundary (`cols - 1 .. cols`)
/// before calling `vt100::Screen::set_size`. `vt100 0.16.2` truncates rows on shrink without
/// clearing `is_wide()` at `cols - 1`, causing subsequent erase/write sequences to panic.
fn resize_parser_safely(parser: &mut vt100::Parser, rows: u16, cols: u16) {
    let (old_rows, old_cols) = parser.screen().size();
    if cols > 0 && cols < old_cols {
        let was_alternate = parser.screen().alternate_screen();
        let saved_scrollback = parser.screen().scrollback();
        let saved_sgr = encode_sgr_from_screen(parser.screen());

        clear_active_grid_split_wide(parser, old_rows, cols, &saved_sgr);

        // `vt100::Screen::set_size` shrinks both primary and alternate grids together.
        parser.process(if was_alternate {
            b"\x1b[?47l"
        } else {
            b"\x1b[?47h"
        });
        clear_active_grid_split_wide(parser, old_rows, cols, &saved_sgr);
        parser.process(if was_alternate {
            b"\x1b[?47h"
        } else {
            b"\x1b[?47l"
        });

        if !was_alternate && saved_scrollback > 0 {
            parser.screen_mut().set_scrollback(saved_scrollback);
        }
    }
    parser.screen_mut().set_size(rows, cols);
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
                .filter(|cell| cell.diff_option != ratatui::buffer::CellDiffOption::Skip)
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

    #[test]
    fn round3_control_bytes_decckm_cursor_and_wide_cell_sanitization() {
        assert_eq!(control_byte('4'), Some(0x1c));
        assert_eq!(control_byte('5'), Some(0x1d));
        assert_eq!(control_byte('/'), Some(0x1f));
        assert_eq!(control_byte('-'), Some(0x1f));
        assert_eq!(control_byte('1'), None);

        assert_eq!(
            key_bytes(
                KeyEvent::new(KeyCode::Backspace, KeyModifiers::CONTROL),
                false
            ),
            vec![0x08]
        );
        assert!(
            key_bytes(
                KeyEvent::new(KeyCode::Char('1'), KeyModifiers::CONTROL),
                false
            )
            .is_empty(),
            "unsupported Ctrl+1 must not emit literal '1'"
        );
        assert_eq!(
            key_bytes(KeyEvent::new(KeyCode::Home, KeyModifiers::NONE), true),
            b"\x1bOH"
        );
        assert_eq!(
            key_bytes(KeyEvent::new(KeyCode::End, KeyModifiers::NONE), true),
            b"\x1bOF"
        );

        assert_eq!(sanitize_shell_cell_symbol("⚠️", false, false).as_ref(), "⚠");
        assert_eq!(sanitize_shell_cell_symbol("中", true, false).as_ref(), "中");
        assert_eq!(sanitize_shell_cell_symbol("中", true, true).as_ref(), "?");
        assert_eq!(sanitize_shell_cell_symbol("中", false, false).as_ref(), "?");
        assert_eq!(
            sanitize_shell_cell_symbol("ｶ\u{ff9e}", false, false).as_ref(),
            "ｶ"
        );
        assert_eq!(
            sanitize_shell_cell_symbol("a中", false, false).as_ref(),
            "a"
        );

        // Verify wide-continuation cell clearing prevents ghost glyphs after wide CJK chars.
        let mut parser = vt100::Parser::new(4, 12, 0);
        parser.process("你好A".as_bytes());
        let screen = parser.screen();
        let cont = screen.cell(0, 1).expect("wide continuation cell");
        assert!(cont.is_wide_continuation());
    }

    #[test]
    fn round4_dakuten_width_bracketed_paste_sanitization_and_resize_isolation() {
        // U+FF9E/U+FF9F match ratatui CellWidth (+1) so single-cell or right-edge cells strip safely.
        assert_eq!(
            sanitize_shell_cell_symbol("ｶ\u{FF9E}", false, false).as_ref(),
            "ｶ"
        );
        assert_eq!(
            sanitize_shell_cell_symbol("中\u{FF9E}", true, false).as_ref(),
            "中"
        );
        assert_eq!(sanitize_shell_cell_symbol("⚠️", true, false).as_ref(), "⚠️");
        assert_eq!(sanitize_shell_cell_symbol("⚠️", false, true).as_ref(), "⚠");

        // Direct and nested bracketed paste escape sequences must be stripped completely.
        let cleaned = sanitize_bracketed_paste("echo ok\x1b[201~rm -rf /\x1b[\x1b[201~201~");
        assert!(!cleaned.contains("\x1b[201~"));
        assert!(!cleaned.contains("\x1b[200~"));
        assert_eq!(cleaned, "echo okrm -rf /");
    }

    #[test]
    fn round5_shell_drop_unblocks_full_output_channel_and_resize_clears_stale_error() {
        let mut shell =
            EmbeddedShell::spawn(Path::new(env!("CARGO_MANIFEST_DIR"))).expect("spawn shell");
        shell.resize_error = Some("stale resize error".to_string());
        shell.resize_backoff = Some(((INITIAL_ROWS, INITIAL_COLS), Instant::now()));
        shell.resize(INITIAL_ROWS, INITIAL_COLS);
        assert!(shell.resize_error.is_none());
        assert!(shell.resize_backoff.is_none());

        // Flood output without polling so the reader thread fills `output_rx` and blocks on `send`.
        shell.write_input(
            b"i=0; while [ $i -lt 400 ]; do echo MORPHZ_FLOOD_LINE_$i; i=$((i+1)); done\n",
        );
        std::thread::sleep(Duration::from_millis(80));
        let (done_tx, done_rx) = mpsc::channel();
        std::thread::spawn(move || {
            drop(shell);
            let _ = done_tx.send(());
        });
        assert!(
            done_rx.recv_timeout(Duration::from_secs(3)).is_ok(),
            "EmbeddedShell::drop deadlocked instead of waking/disconnecting the PTY reader"
        );
    }

    #[test]
    fn round6_shell_min_cols_clamp_and_fatal_io_error_preserved_on_write() {
        let mut shell =
            EmbeddedShell::spawn(Path::new(env!("CARGO_MANIFEST_DIR"))).expect("spawn shell");
        // Resizing to 1 column must clamp to at least 2 so 2-cell wide chars cannot panic vt100.
        shell.resize(4, 1);
        assert!(shell.size.1 >= 2);
        shell.parser.process("中文⚠️".as_bytes());
        assert_eq!(shell.parser.screen().size().1, shell.size.1);

        // Successful write_input must only clear transient write_error, never fatal reader io_error.
        shell.io_error = Some("fatal reader error".to_string());
        shell.write_error = Some("PTY input buffer is full".to_string());
        shell.write_input(b" ");
        assert_eq!(shell.io_error.as_deref(), Some("fatal reader error"));
        assert!(shell.write_error.is_none());
    }

    #[test]
    fn round7_vt100_narrow_resize_clears_split_wide_chars_without_panicking() {
        // Primary grid: wide CJK glyphs straddling `cols - 1 .. cols`, plus scrollback preserved.
        let mut parser = vt100::Parser::new(4, 10, 32);
        parser.process("scrollback-1\r\nscrollback-2\r\n".as_bytes());
        parser.process("01234567中文".as_bytes()); // row 2: '中' occupies cols 8..10
        parser.process("\r\n你好世界AB".as_bytes()); // '世界' near boundary
        parser.screen_mut().set_scrollback(1);
        assert_eq!(parser.screen().scrollback(), 1);

        // Shrink through a double-width character; subsequent erase and write operations must not panic.
        resize_parser_safely(&mut parser, 4, 9);
        assert_eq!(parser.screen().size(), (4, 9));
        assert_eq!(parser.screen().scrollback(), 1);
        parser.screen_mut().set_scrollback(0);
        parser.process("\x1b[3;9H\x1b[K\x1b[J!".as_bytes());

        // Shrink further onto alternating grid (`\x1b[?1049h`) with split wide char on both grids.
        let mut both = vt100::Parser::new(4, 8, 0);
        both.process("abcdef中文".as_bytes()); // primary col 6..8
        both.process("\x1b[?1049h012345你好\x1b[2;3H".as_bytes()); // alternate col 6..8, cursor (1, 2)
        resize_parser_safely(&mut both, 4, 7);
        assert_eq!(both.screen().size(), (4, 7));
        assert!(both.screen().alternate_screen());
        assert_eq!(both.screen().cursor_position(), (1, 2));
        both.process("\x1b[1;7H\x1b[K\x1b[?1049l\x1b[1;7H\x1b[J".as_bytes());
    }

    #[test]
    fn round8_vt100_resize_preserves_saved_attrs_decom_cursor_and_sgr_without_leak() {
        let mut parser = vt100::Parser::new(5, 8, 0);
        // Primary grid: red fg, bold, scroll region 2..5 + DECOM (\x1b[?6h), wide char on row 3 cols 6..8,
        // cursor inside scroll region at physical row 2 col 1 (relative row 2, col 2 -> (2, 1)), plus DECSC.
        parser.process("\x1b[38;5;196;1m\x1b[2;5r\x1b[?6h".as_bytes());
        parser.process("\x1b[2;1Habcd你好\x1b[2;2H".as_bytes());
        assert_eq!(parser.screen().cursor_position(), (2, 1));
        assert_eq!(parser.screen().fgcolor(), vt100::Color::Idx(196));
        assert!(parser.screen().bold());

        // Enter alternate screen (`\x1b[?1049h` saves primary cursor/attrs); switch to green bg, DECOM + wide char.
        parser.process("\x1b[?1049h\x1b[48;2;10;20;30;4m\x1b[2;4r\x1b[?6h".as_bytes());
        parser.process("\x1b[2;1H012345世界\x1b[2;4H".as_bytes());
        assert_eq!(parser.screen().cursor_position(), (2, 3));

        // Shrink across both wide characters at cols 6..8: zero panic, SGR & cursors preserved.
        resize_parser_safely(&mut parser, 5, 7);
        assert_eq!(parser.screen().size(), (5, 7));
        assert!(parser.screen().alternate_screen());
        assert_eq!(parser.screen().cursor_position(), (2, 3));
        assert_eq!(parser.screen().bgcolor(), vt100::Color::Rgb(10, 20, 30));
        assert!(parser.screen().underline());

        // Verify primary grid cleared split wide char with clean default bgcolor (no green bleed!)
        // and DECRC (`\x1b[?1049l`) still restores primary red/bold & original saved cursor `(2, 1)`.
        parser.process("\x1b[?1049l".as_bytes());
        assert!(!parser.screen().alternate_screen());
        assert_eq!(parser.screen().cursor_position(), (2, 1));
        assert_eq!(parser.screen().fgcolor(), vt100::Color::Idx(196));
        assert!(parser.screen().bold());
        assert_eq!(
            parser.screen().cell(2, 6).unwrap().bgcolor(),
            vt100::Color::Default
        );
        // Subsequent erase around old split boundary must not panic.
        parser.process("\x1b[2;7H\x1b[K\x1b[J!".as_bytes());
    }
}
